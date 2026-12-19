import { batch, signal } from "nsh";
import {
  Mcp,
  type McpProbeEntry,
  type McpServerInput,
  type McpServerRecord,
} from "nsp-native";
import { sessionStore } from "./session";

export interface McpFeedback {
  tone: "info" | "success" | "danger";
  text: string;
  suggestReload?: boolean;
}

class McpStore {
  readonly servers = signal<McpServerRecord[]>([]);
  readonly probes = signal<Record<string, McpProbeEntry>>({});
  readonly probeNote = signal<string | null>(null);
  readonly loading = signal<boolean>(false);
  readonly probing = signal<boolean>(false);
  readonly busyKey = signal<string | null>(null);
  readonly feedback = signal<McpFeedback | null>(null);

  private cwd(): string | null {
    return sessionStore.workspace()?.path ?? null;
  }

  configPath(local: boolean): string {
    return Mcp.configPath(local, this.cwd());
  }

  async refresh(): Promise<void> {
    this.loading.set(true);
    try {
      const list = await Mcp.listServers(this.cwd());
      this.servers.set(list);
    } catch {
      // Keep previous list on transient read error
    } finally {
      this.loading.set(false);
    }
  }

  async probeStatus(): Promise<void> {
    if (this.probing()) return;
    this.probing.set(true);
    this.feedback.set(null);
    try {
      const res = await Mcp.probeStatus(this.cwd());
      const map: Record<string, McpProbeEntry> = {};
      for (const entry of res.servers) {
        map[entry.name] = entry;
      }
      batch(() => {
        this.probes.set(map);
        this.probeNote.set(res.note ?? null);
        if (!res.ok && res.error) {
          this.feedback.set({ tone: "danger", text: res.error });
        } else if (res.error) {
          this.feedback.set({ tone: "danger", text: res.error });
        } else {
          const connected = res.servers.filter((s) => s.state === "connected").length;
          this.feedback.set({
            tone: "info",
            text:
              res.servers.length === 0
                ? "No MCP servers configured."
                : `Checked ${res.servers.length} ${res.servers.length === 1 ? "server" : "servers"} (${connected} connected).`,
          });
        }
      });
    } catch (err) {
      this.feedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.probing.set(false);
    }
  }

  async saveServer(input: McpServerInput): Promise<boolean> {
    const key = `save:${input.name}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Mcp.upsertServer(input, this.cwd());
      if (res.ok) {
        await this.refresh();
        this.feedback.set({
          tone: "success",
          text: res.message || `Saved MCP server "${input.name}".`,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || "Failed to save MCP server.",
      });
      return false;
    } catch (err) {
      this.feedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async importJson(rawJson: string, local: boolean): Promise<boolean> {
    const key = "import:json";
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Mcp.importJson(rawJson, local, this.cwd());
      if (res.ok) {
        await this.refresh();
        this.feedback.set({
          tone: "success",
          text: res.message || "Imported MCP servers.",
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || "Failed to import MCP JSON.",
      });
      return false;
    } catch (err) {
      this.feedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async toggleEnabled(server: McpServerRecord): Promise<void> {
    const key = `toggle:${server.name}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const local = server.scope === "project";
      const res = await Mcp.setEnabled(server.name, !server.enabled, local, this.cwd());
      if (res.ok) {
        await this.refresh();
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
      } else {
        this.feedback.set({
          tone: "danger",
          text: res.error || `Failed to update "${server.name}".`,
        });
      }
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async changeExposure(server: McpServerRecord, exposure: string): Promise<void> {
    if (!exposure || exposure === server.exposure) return;
    const key = `exposure:${server.name}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const local = server.scope === "project";
      const res = await Mcp.setExposure(server.name, exposure, local, this.cwd());
      if (res.ok) {
        await this.refresh();
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
      } else {
        this.feedback.set({
          tone: "danger",
          text: res.error || `Failed to update exposure for "${server.name}".`,
        });
      }
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async removeServer(server: McpServerRecord): Promise<void> {
    const key = `remove:${server.name}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const local = server.scope === "project";
      const res = await Mcp.removeServer(server.name, local, this.cwd());
      if (res.ok) {
        await this.refresh();
        this.probes.update((map) => {
          const next = { ...map };
          delete next[server.name];
          return next;
        });
        this.feedback.set({
          tone: "info",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
      } else {
        this.feedback.set({
          tone: "danger",
          text: res.error || `Failed to remove "${server.name}".`,
        });
      }
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async login(server: McpServerRecord): Promise<void> {
    const key = `auth:${server.name}`;
    this.busyKey.set(key);
    this.feedback.set({
      tone: "info",
      text: `Opening browser to sign in to "${server.name}"…`,
    });
    try {
      const res = await Mcp.login(server.name, server.scope === "project", this.cwd());
      if (res.ok) {
        this.feedback.set({
          tone: "success",
          text: res.message || `Signed in to "${server.name}".`,
          suggestReload: sessionStore.connection() === "connected",
        });
        void this.probeStatus();
      } else {
        this.feedback.set({
          tone: "danger",
          text: res.error || `Sign-in failed for "${server.name}".`,
        });
      }
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async logout(server: McpServerRecord): Promise<void> {
    const key = `auth:${server.name}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Mcp.logout(server.name, server.scope === "project", this.cwd());
      if (res.ok) {
        this.feedback.set({
          tone: "info",
          text: res.message || `Signed out of "${server.name}".`,
          suggestReload: sessionStore.connection() === "connected",
        });
      } else {
        this.feedback.set({
          tone: "danger",
          text: res.error || `Sign-out failed for "${server.name}".`,
        });
      }
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async reloadPi(): Promise<void> {
    const ws = sessionStore.workspace();
    if (!ws) return;
    this.feedback.set({ tone: "info", text: "Reloading Pi session with updated MCP servers…" });
    const ok = await sessionStore.openWorkspace(ws.path, {
      sessionPath: sessionStore.activeSessionFile() ?? undefined,
      promote: false,
    });
    if (ok) {
      this.feedback.set({ tone: "success", text: "Pi reloaded with updated MCP configuration." });
    }
  }
}

export const mcpStore = new McpStore();
