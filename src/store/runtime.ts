import { batch, signal, Storage } from "nsh";
import {
  Providers,
  Runtime,
  type CustomProviderInput,
  type PiCoreSettings,
  type PiCoreSettingsInput,
  type PiRuntimeStatus,
  type PiVersionCheckResult,
  type ProviderOverview,
  type ProviderRecord,
  type SaveProviderInput,
} from "nsp-native";
import { sessionStore } from "./session";

const STORAGE_CUSTOM_PI_BIN = "nsp.piBinaryOverride.v1";

export interface RuntimeFeedback {
  tone: "info" | "success" | "danger";
  text: string;
  suggestReload?: boolean;
}

class RuntimeStore {
  // Pi CLI runtime detection, install, and update state
  readonly status = signal<PiRuntimeStatus | null>(null);
  readonly checked = signal<boolean>(false);
  readonly setupDialogOpen = signal<boolean>(false);
  readonly customBinaryPath = signal<string>("");

  readonly checkingUpdate = signal<boolean>(false);
  readonly versionCheck = signal<PiVersionCheckResult | null>(null);

  readonly installing = signal<boolean>(false);
  readonly installMethod = signal<"official" | "npm" | null>(null);
  readonly installOutput = signal<string>("");
  readonly installError = signal<string | null>(null);
  readonly installSucceeded = signal<boolean>(false);

  readonly updatingTarget = signal<"self" | "all" | "models" | null>(null);
  readonly updateOutput = signal<string>("");
  readonly runtimeFeedback = signal<RuntimeFeedback | null>(null);

  // Providers (auth.json + models.json)
  readonly providerOverview = signal<ProviderOverview | null>(null);
  readonly providersLoading = signal<boolean>(false);
  readonly providerBusyId = signal<string | null>(null);
  readonly providerFeedback = signal<RuntimeFeedback | null>(null);

  // Core Pi preferences (~/.pi/agent/settings.json)
  readonly coreSettings = signal<PiCoreSettings | null>(null);
  readonly savingCoreSettings = signal<boolean>(false);

  private initialized = false;
  private lastVersionCheckMs = 0;

  private activeOverride(): string | null {
    const val = this.customBinaryPath().trim();
    return val.length > 0 ? val : null;
  }

  providers(): ProviderRecord[] {
    return this.providerOverview()?.providers ?? [];
  }

  configuredProviderCount(): number {
    return this.providerOverview()?.configuredCount ?? 0;
  }

  /**
   * Startup preflight: restores optional custom Pi path, detects whether `pi` CLI is installed,
   * loads configured providers + core preferences, and opens the guided installer dialog if Pi
   * is missing.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    try {
      const savedBin = await Storage.getItem(STORAGE_CUSTOM_PI_BIN);
      if (savedBin && savedBin.trim().length > 0) {
        const trimmed = savedBin.trim();
        this.customBinaryPath.set(trimmed);
        sessionStore.setPiBinaryOverride(trimmed);
      }
    } catch {
      // Ignore storage read failures
    }

    const [st] = await Promise.all([
      this.refreshStatus(),
      this.refreshProviders(),
      this.refreshCoreSettings(),
    ]);

    batch(() => {
      this.checked.set(true);
      if (st && !st.installed) {
        this.setupDialogOpen.set(true);
      }
    });
  }

  async refreshStatus(): Promise<PiRuntimeStatus | null> {
    try {
      const st = await Runtime.inspect(this.activeOverride());
      this.status.set(st);
      return st;
    } catch {
      return this.status();
    }
  }

  async refreshProviders(): Promise<void> {
    this.providersLoading.set(true);
    try {
      const overview = await Providers.list();
      this.providerOverview.set(overview);
    } catch {
      // Keep prior snapshot on transient error
    } finally {
      this.providersLoading.set(false);
    }
  }

  async refreshCoreSettings(): Promise<void> {
    try {
      const settings = await Runtime.getCoreSettings();
      this.coreSettings.set(settings);
    } catch {
      // Keep prior settings on transient error
    }
  }

  async refreshAllForSettings(): Promise<void> {
    await Promise.all([
      this.refreshStatus(),
      this.refreshProviders(),
      this.refreshCoreSettings(),
    ]);
  }

  async checkForUpdates(force = false): Promise<void> {
    if (this.checkingUpdate()) return;
    const now = Date.now();
    if (!force && this.versionCheck()?.ok && now - this.lastVersionCheckMs < 5 * 60_000) {
      return;
    }
    this.checkingUpdate.set(true);
    try {
      const res = await Runtime.checkLatestVersion(this.activeOverride());
      this.versionCheck.set(res);
      if (res.ok) {
        this.lastVersionCheckMs = Date.now();
      } else if (force && res.error) {
        this.runtimeFeedback.set({
          tone: "danger",
          text: res.error,
        });
      }
    } catch (err) {
      if (force) {
        this.runtimeFeedback.set({
          tone: "danger",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.checkingUpdate.set(false);
    }
  }

  /** Saves or clears a custom Pi CLI path override and re-inspects the runtime. */
  async setCustomBinaryPath(rawPath: string): Promise<boolean> {
    const trimmed = rawPath.trim();
    this.customBinaryPath.set(trimmed);
    sessionStore.setPiBinaryOverride(trimmed || null);
    try {
      if (trimmed) {
        await Storage.setItem(STORAGE_CUSTOM_PI_BIN, trimmed);
      } else {
        await Storage.removeItem(STORAGE_CUSTOM_PI_BIN);
      }
    } catch {
      // Non-fatal storage error
    }

    const st = await this.refreshStatus();
    if (st?.installed) {
      batch(() => {
        this.installError.set(null);
        this.installSucceeded.set(true);
        this.runtimeFeedback.set({
          tone: "success",
          text: st.version
            ? `Using Pi v${st.version} (${st.binaryPath ?? "detected"}).`
            : `Detected Pi at ${st.binaryPath ?? "custom path"}.`,
          suggestReload: sessionStore.workspace() !== null,
        });
      });
      if (sessionStore.workspace() !== null && sessionStore.connection() === "error") {
        void sessionStore.reconnect();
      }
      return true;
    }

    const msg = trimmed
      ? `No runnable Pi CLI found at "${trimmed}".`
      : "Cleared custom Pi path. Pi CLI is still not detected.";
    this.installError.set(msg);
    this.runtimeFeedback.set({ tone: "danger", text: msg });
    return false;
  }

  /** Runs one-click in-app Pi installation via the official installer or npm. */
  async installPi(method: "official" | "npm" = "official"): Promise<boolean> {
    if (this.installing()) return false;
    batch(() => {
      this.installing.set(true);
      this.installMethod.set(method);
      this.installError.set(null);
      this.installOutput.set("");
      this.installSucceeded.set(false);
    });

    try {
      const res = await Runtime.installPi(method);
      const st = await this.refreshStatus();
      await this.refreshProviders();

      if (res.ok && st?.installed) {
        batch(() => {
          this.installOutput.set(res.output);
          this.installSucceeded.set(true);
          this.installError.set(null);
          this.runtimeFeedback.set({
            tone: "success",
            text: res.version ? `Installed Pi v${res.version}.` : "Installed Pi CLI.",
            suggestReload: sessionStore.workspace() !== null,
          });
        });
        // If user already had a workspace waiting in error state, reconnect cleanly.
        if (sessionStore.workspace() !== null && sessionStore.connection() === "error") {
          void sessionStore.reconnect();
        }
        return true;
      }

      batch(() => {
        this.installOutput.set(res.output);
        this.installError.set(res.error ?? "Pi installation did not complete.");
      });
      return false;
    } catch (err) {
      this.installError.set(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      batch(() => {
        this.installing.set(false);
        this.installMethod.set(null);
      });
    }
  }

  /** Updates Pi (`self`), Pi + extensions (`all`), or refreshes provider model catalogs (`models`). */
  async updatePi(target: "self" | "all" | "models"): Promise<boolean> {
    if (this.updatingTarget() !== null) return false;
    batch(() => {
      this.updatingTarget.set(target);
      this.updateOutput.set("");
      this.runtimeFeedback.set(null);
    });

    try {
      const res = await Runtime.updatePi(target, this.activeOverride());
      const st = await this.refreshStatus();
      if (target !== "models" && res.ok) {
        // Sync cached version check with newly installed version.
        const prev = this.versionCheck();
        if (prev && st?.version) {
          this.versionCheck.set({
            ...prev,
            currentVersion: st.version,
            updateAvailable:
              prev.latestVersion !== null && prev.latestVersion !== st.version
                ? prev.updateAvailable
                : false,
          });
        }
        void this.checkForUpdates(true);
      }

      this.updateOutput.set(res.output);
      if (res.ok) {
        const label =
          target === "models"
            ? "Refreshed Pi model catalogs."
            : target === "all"
              ? st?.version
                ? `Updated Pi (v${st.version}) and extensions.`
                : "Updated Pi and extensions."
              : st?.version
                ? `Pi is now on v${st.version}.`
                : "Updated Pi CLI.";
        this.runtimeFeedback.set({
          tone: "success",
          text: label,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }

      this.runtimeFeedback.set({
        tone: "danger",
        text: res.error ?? "Update command failed.",
      });
      return false;
    } catch (err) {
      this.runtimeFeedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.updatingTarget.set(null);
    }
  }

  async saveCoreSettings(input: PiCoreSettingsInput): Promise<boolean> {
    if (this.savingCoreSettings()) return false;
    this.savingCoreSettings.set(true);
    try {
      const res = await Runtime.saveCoreSettings(input);
      if (!res.ok) {
        this.runtimeFeedback.set({
          tone: "danger",
          text: res.error ?? "Failed to save Pi preferences.",
        });
        return false;
      }
      await this.refreshCoreSettings();
      this.runtimeFeedback.set({
        tone: "success",
        text: "Saved Pi preferences to settings.json.",
        suggestReload: sessionStore.connection() === "connected",
      });
      return true;
    } catch (err) {
      this.runtimeFeedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.savingCoreSettings.set(false);
    }
  }

  async saveProviderApiKey(input: SaveProviderInput): Promise<boolean> {
    this.providerBusyId.set(input.id);
    this.providerFeedback.set(null);
    try {
      const res = await Providers.saveApiKey(input);
      if (!res.ok) {
        this.providerFeedback.set({
          tone: "danger",
          text: res.error ?? "Failed to save API key.",
        });
        return false;
      }
      await this.refreshProviders();
      this.providerFeedback.set({
        tone: "success",
        text: res.message,
        suggestReload: sessionStore.connection() === "connected",
      });
      return true;
    } catch (err) {
      this.providerFeedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.providerBusyId.set(null);
    }
  }

  async removeProviderApiKey(providerId: string): Promise<boolean> {
    this.providerBusyId.set(providerId);
    this.providerFeedback.set(null);
    try {
      const res = await Providers.removeApiKey(providerId);
      if (!res.ok) {
        this.providerFeedback.set({
          tone: "danger",
          text: res.error ?? "Failed to remove API key.",
        });
        return false;
      }
      await this.refreshProviders();
      this.providerFeedback.set({
        tone: "info",
        text: res.message,
        suggestReload: sessionStore.connection() === "connected",
      });
      return true;
    } catch (err) {
      this.providerFeedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.providerBusyId.set(null);
    }
  }

  async saveCustomProvider(input: CustomProviderInput): Promise<boolean> {
    this.providerBusyId.set(input.id || "custom");
    this.providerFeedback.set(null);
    try {
      const res = await Providers.saveCustomProvider(input);
      if (!res.ok) {
        this.providerFeedback.set({
          tone: "danger",
          text: res.error ?? "Failed to save custom provider.",
        });
        return false;
      }
      await this.refreshProviders();
      this.providerFeedback.set({
        tone: "success",
        text: res.message,
        suggestReload: sessionStore.connection() === "connected",
      });
      return true;
    } catch (err) {
      this.providerFeedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.providerBusyId.set(null);
    }
  }

  async removeCustomProvider(providerId: string): Promise<boolean> {
    this.providerBusyId.set(providerId);
    this.providerFeedback.set(null);
    try {
      const res = await Providers.removeCustomProvider(providerId);
      if (!res.ok) {
        this.providerFeedback.set({
          tone: "danger",
          text: res.error ?? "Failed to remove custom provider.",
        });
        return false;
      }
      await this.refreshProviders();
      this.providerFeedback.set({
        tone: "info",
        text: res.message,
        suggestReload: sessionStore.connection() === "connected",
      });
      return true;
    } catch (err) {
      this.providerFeedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.providerBusyId.set(null);
    }
  }

  async reloadPi(): Promise<void> {
    await sessionStore.reconnect();
    this.runtimeFeedback.set({
      tone: "success",
      text: "Reloaded Pi session with updated runtime & provider settings.",
    });
    this.providerFeedback.set({
      tone: "success",
      text: "Reloaded Pi — newly configured models are ready in the model selector.",
    });
  }
}

export const runtimeStore = new RuntimeStore();
