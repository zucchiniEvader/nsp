import { batch, signal } from "nsh";
import {
  Artifacts,
  type ArtifactDetail,
  type ArtifactSummary,
  type PublishArtifactInput,
} from "nsp-native";
import { sessionStore } from "./session";

export type ArtifactViewMode = "preview" | "code";

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes || 0))} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function artifactSupportsCodeView(kind: string): boolean {
  return kind === "html" || kind === "svg" || kind === "markdown" || kind === "code";
}

class ArtifactsStore {
  readonly panelOpen = signal<boolean>(false);
  readonly panelWidth = signal<number>(480);

  readonly artifacts = signal<ArtifactSummary[]>([]);
  readonly loading = signal<boolean>(false);

  readonly selectedId = signal<string | null>(null);
  readonly selectedVersion = signal<number | null>(null);
  readonly activeDetail = signal<ArtifactDetail | null>(null);
  readonly detailLoading = signal<boolean>(false);
  readonly detailError = signal<string | null>(null);

  readonly viewMode = signal<ArtifactViewMode>("preview");
  readonly webViewReloadKey = signal<number>(0);

  private currentSessionId: string | null = null;
  private listSeq = 0;
  private loadSeq = 0;

  /**
   * Synchronizes artifacts strictly to the active Pi session.
   * Resets selection and closes the panel when switching sessions so artifacts never bleed across sessions.
   */
  async syncSession(sessionId: string | null): Promise<ArtifactSummary[]> {
    const normalized = sessionId?.trim() || null;
    if (normalized === this.currentSessionId) {
      return this.artifacts();
    }
    this.currentSessionId = normalized;
    this.loadSeq += 1;

    batch(() => {
      this.panelOpen.set(false);
      this.selectedId.set(null);
      this.selectedVersion.set(null);
      this.activeDetail.set(null);
      this.detailLoading.set(false);
      this.detailError.set(null);
      this.artifacts.set([]);
    });

    if (!normalized) {
      this.listSeq += 1;
      this.loading.set(false);
      return [];
    }

    return this.refresh(normalized);
  }

  async refresh(explicitSessionId?: string | null): Promise<ArtifactSummary[]> {
    const sid =
      (explicitSessionId ?? this.currentSessionId ?? sessionStore.activeSessionId())?.trim() ||
      null;
    this.currentSessionId = sid;
    const seq = ++this.listSeq;

    if (!sid) {
      batch(() => {
        this.artifacts.set([]);
        this.loading.set(false);
        this.panelOpen.set(false);
        this.selectedId.set(null);
        this.selectedVersion.set(null);
        this.activeDetail.set(null);
      });
      return [];
    }

    this.loading.set(true);
    try {
      const list = await Artifacts.list(sid);
      if (seq !== this.listSeq) return this.artifacts();
      batch(() => {
        this.artifacts.set(list);
        if (list.length === 0) {
          this.panelOpen.set(false);
          this.selectedId.set(null);
          this.selectedVersion.set(null);
          this.activeDetail.set(null);
        } else if (this.selectedId() && !list.some((item) => item.id === this.selectedId())) {
          this.selectedId.set(null);
          this.selectedVersion.set(null);
          this.activeDetail.set(null);
        }
      });
      return list;
    } catch {
      return this.artifacts();
    } finally {
      if (seq === this.listSeq) {
        this.loading.set(false);
      }
    }
  }

  /** Opens the sidebar directly into the current session's flat artifacts list. */
  openList(): boolean {
    if (this.artifacts().length === 0) return false;
    this.loadSeq += 1;
    batch(() => {
      this.selectedId.set(null);
      this.selectedVersion.set(null);
      this.activeDetail.set(null);
      this.detailLoading.set(false);
      this.detailError.set(null);
      this.panelOpen.set(true);
    });
    void this.refresh();
    return true;
  }

  closePanel(): void {
    this.loadSeq += 1;
    batch(() => {
      this.panelOpen.set(false);
      this.selectedId.set(null);
      this.selectedVersion.set(null);
      this.activeDetail.set(null);
      this.detailLoading.set(false);
      this.detailError.set(null);
    });
  }

  togglePanel(): boolean {
    if (this.panelOpen()) {
      this.closePanel();
      return true;
    }
    return this.openList();
  }

  backToList(): void {
    this.loadSeq += 1;
    batch(() => {
      this.selectedId.set(null);
      this.selectedVersion.set(null);
      this.activeDetail.set(null);
      this.detailLoading.set(false);
      this.detailError.set(null);
    });
    void this.refresh();
  }

  async openArtifact(id: string, version?: number | null): Promise<void> {
    const seq = ++this.loadSeq;
    batch(() => {
      this.panelOpen.set(true);
      this.selectedId.set(id);
      this.selectedVersion.set(version ?? null);
      this.detailLoading.set(true);
      this.detailError.set(null);
    });

    try {
      const detail = await Artifacts.getVersion(id, version ?? null);
      if (seq !== this.loadSeq) return;
      batch(() => {
        this.activeDetail.set(detail);
        this.selectedVersion.set(detail.activeVersion);
        this.viewMode.set(detail.summary.kind === "code" ? "code" : "preview");
        this.detailError.set(null);
      });
    } catch (err) {
      if (seq !== this.loadSeq) return;
      this.detailError.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === this.loadSeq) {
        this.detailLoading.set(false);
      }
    }
  }

  async selectVersion(version: number): Promise<void> {
    const id = this.selectedId();
    if (!id) return;
    await this.openArtifact(id, version);
  }

  reloadPreview(): void {
    this.webViewReloadKey.update((k) => k + 1);
    const id = this.selectedId();
    if (id) {
      void this.openArtifact(id, this.selectedVersion());
    }
  }

  /**
   * Called when Pi finishes `artifact_publish` in the active session.
   * Refreshes this session's list so the TopBar button appears/updates; if the user is
   * already viewing that artifact in the open sidebar, refreshes it to the new revision.
   */
  async onArtifactPublished(artifactId?: string | null, version?: number | null): Promise<void> {
    const list = await this.refresh();
    if (!this.panelOpen()) return;
    if (artifactId && this.selectedId() === artifactId && list.some((item) => item.id === artifactId)) {
      await this.openArtifact(artifactId, version ?? null);
    }
  }

  async publish(input: PublishArtifactInput): Promise<ArtifactSummary | null> {
    try {
      const sid = input.sessionId ?? sessionStore.activeSessionId();
      const created = await Artifacts.publish({
        ...input,
        sessionId: sid,
      });
      await this.onArtifactPublished(created.id, created.latestVersion);
      return created;
    } catch (err) {
      this.detailError.set(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async deleteArtifact(id: string): Promise<boolean> {
    try {
      const deleted = await Artifacts.delete(id);
      if (deleted) {
        const remaining = await this.refresh();
        if (remaining.length === 0) {
          this.closePanel();
        } else if (this.selectedId() === id) {
          this.backToList();
        }
      }
      return deleted;
    } catch (err) {
      this.detailError.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }
}

export const artifactsStore = new ArtifactsStore();
