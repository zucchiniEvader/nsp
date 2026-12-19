import { batch, signal } from "nsh";
import { Packages, type InstalledPackage } from "nsp-native";
import { sessionStore } from "./session";

export type PluginTab = "catalog" | "installed" | "skills" | "custom";
export type PluginScope = "user" | "project";
export type CatalogSort = "popular" | "relevance" | "updated";

export interface CatalogPackage {
  name: string;
  version: string;
  description: string;
  publisher: string | null;
  keywords: string[];
  monthlyDownloads: number;
  updatedMs: number;
  piGalleryUrl: string;
  repositoryUrl: string | null;
  homepageUrl: string | null;
  npmUrl: string | null;
}

export interface PluginBanner {
  tone: "info" | "success" | "danger";
  message: string;
  needsReload?: boolean;
}

const NPM_SEARCH_ENDPOINT = "https://registry.npmjs.org/-/v1/search";
const PAGE_SIZE = 24;

function cleanRepoUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url = raw.trim();
  if (url.startsWith("git+")) url = url.slice(4);
  if (url.endsWith(".git")) url = url.slice(0, -4);
  if (url.startsWith("https://") || url.startsWith("http://")) return url;
  return null;
}

function parseCatalogObject(obj: unknown): CatalogPackage | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  const pkg = rec.package as Record<string, unknown> | undefined;
  if (!pkg || typeof pkg.name !== "string" || !pkg.name.trim()) return null;

  const name = pkg.name.trim();
  const version = typeof pkg.version === "string" ? pkg.version : "";
  const description = typeof pkg.description === "string" ? pkg.description.trim() : "";

  const publisherObj = pkg.publisher as Record<string, unknown> | undefined;
  const publisher =
    publisherObj && typeof publisherObj.username === "string" && publisherObj.username.trim()
      ? publisherObj.username.trim()
      : null;

  const rawKeywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
  const keywords = rawKeywords
    .filter((k): k is string => typeof k === "string")
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length > 0 && k !== "pi-package" && k !== "pi")
    .slice(0, 4);

  const downloads = rec.downloads as Record<string, unknown> | undefined;
  const monthlyDownloads =
    downloads && typeof downloads.monthly === "number" && Number.isFinite(downloads.monthly)
      ? downloads.monthly
      : 0;

  const updatedRaw =
    typeof rec.updated === "string"
      ? rec.updated
      : typeof pkg.date === "string"
        ? pkg.date
        : "";
  const parsedTime = updatedRaw ? Date.parse(updatedRaw) : NaN;
  const updatedMs = Number.isFinite(parsedTime) ? parsedTime : 0;

  const links = pkg.links as Record<string, unknown> | undefined;
  const repositoryUrl = cleanRepoUrl(links?.repository);
  const homepageUrl = cleanRepoUrl(links?.homepage);
  const npmUrl = cleanRepoUrl(links?.npm) ?? `https://www.npmjs.com/package/${name}`;
  const piGalleryUrl = `https://pi.dev/packages/${name}`;

  return {
    name,
    version,
    description,
    publisher,
    keywords,
    monthlyDownloads,
    updatedMs,
    piGalleryUrl,
    repositoryUrl,
    homepageUrl,
    npmUrl,
  };
}

export function formatDownloads(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.max(0, Math.round(n)));
}

class PluginsStore {
  readonly tab = signal<PluginTab>("catalog");
  readonly scope = signal<PluginScope>("user");
  readonly query = signal<string>("");
  readonly sort = signal<CatalogSort>("popular");

  readonly catalog = signal<CatalogPackage[]>([]);
  readonly catalogTotal = signal<number>(0);
  readonly isSearching = signal<boolean>(false);
  readonly isLoadingMore = signal<boolean>(false);
  readonly catalogError = signal<string | null>(null);

  readonly installed = signal<InstalledPackage[]>([]);
  readonly isLoadingInstalled = signal<boolean>(false);

  readonly busyKey = signal<string | null>(null);
  readonly banner = signal<PluginBanner | null>(null);
  readonly customSource = signal<string>("");

  private searchSeq = 0;
  private abortController: AbortController | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private hasLoadedCatalog = false;

  /** Loads installed packages (called on app boot for sidebar badge & on view entry). */
  async refreshInstalled(): Promise<void> {
    this.isLoadingInstalled.set(true);
    try {
      const cwd = sessionStore.workspace()?.path ?? null;
      const list = await Packages.listInstalled(cwd);
      this.installed.set(list);
    } catch {
      // Preserve previous installed list on transient error
    } finally {
      this.isLoadingInstalled.set(false);
    }
  }

  /** Called when opening the Plugins marketplace view. */
  async onOpenMarketplace(): Promise<void> {
    if (!sessionStore.workspace() && this.scope() === "project") {
      this.scope.set("user");
    }
    void this.refreshInstalled();
    if (!this.hasLoadedCatalog || this.catalogError()) {
      await this.searchCatalog({ reset: true });
    }
  }

  /** Updates the search query with a crisp debounce to avoid flooding npm. */
  setQuery(next: string): void {
    this.query.set(next);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.searchCatalog({ reset: true });
    }, 260);
  }

  /** Runs an immediate catalog search (e.g. on Return press or sort change). */
  submitSearch(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    void this.searchCatalog({ reset: true });
  }

  /** Updates sort order and re-queries the catalog. */
  setSort(next: CatalogSort): void {
    if (this.sort() === next) return;
    this.sort.set(next);
    this.submitSearch();
  }

  /** Queries npm's official search API scoped strictly to `keywords:pi-package`. */
  async searchCatalog(options: { reset: boolean }): Promise<void> {
    const seq = ++this.searchSeq;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;

    const offset = options.reset ? 0 : this.catalog().length;
    batch(() => {
      this.catalogError.set(null);
      if (options.reset) {
        this.isSearching.set(true);
      } else {
        this.isLoadingMore.set(true);
      }
    });

    try {
      const q = this.query().trim();
      const text = q ? `keywords:pi-package ${q}` : "keywords:pi-package";
      const params = new URLSearchParams({
        text,
        size: String(PAGE_SIZE),
        from: String(offset),
      });

      const sortMode = this.sort();
      if (sortMode === "popular") {
        params.set("popularity", "1.0");
        params.set("quality", "0.2");
        params.set("maintenance", "0.2");
      } else if (sortMode === "updated") {
        params.set("maintenance", "1.0");
        params.set("popularity", "0.1");
        params.set("quality", "0.1");
      }

      const response = await fetch(`${NPM_SEARCH_ENDPOINT}?${params.toString()}`, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });

      if (seq !== this.searchSeq) return;
      if (!response.ok) {
        throw new Error(`Registry search failed (HTTP ${response.status}).`);
      }

      const payload = (await response.json()) as Record<string, unknown>;
      if (seq !== this.searchSeq) return;

      const rawObjects = Array.isArray(payload.objects) ? payload.objects : [];
      const parsed: CatalogPackage[] = [];
      for (const obj of rawObjects) {
        const item = parseCatalogObject(obj);
        if (item) parsed.push(item);
      }

      const total = typeof payload.total === "number" ? payload.total : parsed.length;
      this.hasLoadedCatalog = true;

      batch(() => {
        if (options.reset) {
          this.catalog.set(parsed);
        } else {
          const existingNames = new Set(this.catalog().map((p) => p.name));
          const merged = [...this.catalog(), ...parsed.filter((p) => !existingNames.has(p.name))];
          this.catalog.set(merged);
        }
        this.catalogTotal.set(total);
      });
    } catch (err) {
      if (seq !== this.searchSeq) return;
      const isAbort = err instanceof Error && err.name === "AbortError";
      if (!isAbort) {
        this.catalogError.set(
          err instanceof Error ? err.message : "Could not reach the Pi package catalog.",
        );
      }
    } finally {
      if (seq === this.searchSeq) {
        batch(() => {
          this.isSearching.set(false);
          this.isLoadingMore.set(false);
        });
      }
    }
  }

  /** Returns installed records matching a package name in user and/or project scope. */
  installedForName(name: string): { user?: InstalledPackage; project?: InstalledPackage } {
    const out: { user?: InstalledPackage; project?: InstalledPackage } = {};
    for (const pkg of this.installed()) {
      if (pkg.name === name) {
        if (pkg.scope === "project") out.project = pkg;
        else out.user = pkg;
      }
    }
    return out;
  }

  /** Installs a Pi package source via `pi install <source> [-l --approve]`. */
  async installSource(source: string, scopeOverride?: PluginScope): Promise<boolean> {
    if (this.busyKey()) return false;
    const trimmed = source.trim();
    if (!trimmed) {
      this.banner.set({
        tone: "danger",
        message: "Enter a package source such as npm:pi-mcp-adapter or git:github.com/user/repo.",
      });
      return false;
    }

    const effectiveScope = scopeOverride ?? this.scope();
    const cwd = sessionStore.workspace()?.path ?? null;
    const isLocal = effectiveScope === "project";
    if (isLocal && !cwd) {
      this.banner.set({
        tone: "danger",
        message: "Add and open a project first to install project-scoped packages.",
      });
      return false;
    }

    const key = `install:${trimmed}`;
    batch(() => {
      this.busyKey.set(key);
      this.banner.set({
        tone: "info",
        message: `Installing ${trimmed}${isLocal ? " (project)" : " (global)"}…`,
      });
    });

    try {
      const res = await Packages.install(trimmed, isLocal, cwd);
      await this.refreshInstalled();

      if (res.ok) {
        const connected = sessionStore.connection() === "connected";
        this.banner.set({
          tone: "success",
          message: res.output || `Installed ${trimmed}.`,
          needsReload: connected,
        });
        return true;
      }

      this.banner.set({
        tone: "danger",
        message: res.error || `Failed to install ${trimmed}.`,
      });
      return false;
    } catch (err) {
      this.banner.set({
        tone: "danger",
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.busyKey.set(null);
    }
  }

  /** Removes a configured Pi package via `pi remove <source> [-l --approve]`. */
  async removePackage(source: string, scope: PluginScope): Promise<boolean> {
    if (this.busyKey()) return false;
    const cwd = sessionStore.workspace()?.path ?? null;
    const isLocal = scope === "project";
    const key = `remove:${scope}:${source}`;

    batch(() => {
      this.busyKey.set(key);
      this.banner.set({
        tone: "info",
        message: `Removing ${source}…`,
      });
    });

    try {
      const res = await Packages.remove(source, isLocal, cwd);
      await this.refreshInstalled();

      if (res.ok) {
        const connected = sessionStore.connection() === "connected";
        this.banner.set({
          tone: "success",
          message: res.output || `Removed ${source}.`,
          needsReload: connected,
        });
        return true;
      }

      this.banner.set({
        tone: "danger",
        message: res.error || `Failed to remove ${source}.`,
      });
      return false;
    } catch (err) {
      this.banner.set({
        tone: "danger",
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.busyKey.set(null);
    }
  }

  /** Updates one package (`pi update --extension <source>`) or all (`pi update --extensions`). */
  async updatePackages(source?: string): Promise<boolean> {
    if (this.busyKey()) return false;
    const cwd = sessionStore.workspace()?.path ?? null;
    const key = source ? `update:${source}` : "update:all";

    batch(() => {
      this.busyKey.set(key);
      this.banner.set({
        tone: "info",
        message: source ? `Updating ${source}…` : "Updating installed Pi packages…",
      });
    });

    try {
      const res = await Packages.update(source ?? null, cwd);
      await this.refreshInstalled();

      if (res.ok) {
        const connected = sessionStore.connection() === "connected";
        this.banner.set({
          tone: "success",
          message: res.output || "Packages updated.",
          needsReload: connected,
        });
        return true;
      }

      this.banner.set({
        tone: "danger",
        message: res.error || "Package update failed.",
      });
      return false;
    } catch (err) {
      this.banner.set({
        tone: "danger",
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.busyKey.set(null);
    }
  }

  /** Reconnects active Pi RPC session so newly installed/removed extensions load immediately. */
  async reloadPi(): Promise<void> {
    this.banner.set({
      tone: "info",
      message: "Reloading Pi session with updated packages…",
    });
    await sessionStore.reconnect();
    if (sessionStore.connection() === "connected") {
      this.banner.set({
        tone: "success",
        message: "Pi reloaded with updated packages.",
      });
    }
  }
}

export const pluginsStore = new PluginsStore();
