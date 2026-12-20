import { batch, signal } from "nsh";
import {
  WorkspaceFiles,
  type FileDiffDetail,
  type FilePreview,
  type FileTreeEntry,
  type GitChangeEntry,
  type WorkspaceChangesSnapshot,
} from "nsp-native";
import { animateLayout } from "../ui";
import { artifactsStore } from "./artifacts";

export type InspectorTab = "files" | "changes" | "artifacts";
export type FilePreviewMode = "preview" | "code";
export type DiffLayoutMode = "unified" | "split";

export function filePreviewSupportsCodeToggle(kind: string): boolean {
  return kind === "markdown" || kind === "html" || kind === "svg";
}

export function filePreviewUsesWebView(kind: string): boolean {
  return kind === "html" || kind === "svg" || kind === "pdf" || kind === "image";
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes || 0))} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

class InspectorStore {
  readonly open = signal<boolean>(false);
  readonly width = signal<number>(460);
  readonly activeTab = signal<InspectorTab>("files");

  // ── Files tab (read-only explorer & preview) ─────────────────────────────
  readonly workspacePath = signal<string | null>(null);
  readonly dirEntries = signal<Record<string, FileTreeEntry[]>>({});
  readonly expandedDirs = signal<Record<string, boolean>>({});
  readonly loadingDirs = signal<Record<string, boolean>>({});
  readonly treeError = signal<string | null>(null);

  readonly fileSearchQuery = signal<string>("");
  readonly searchResults = signal<FileTreeEntry[]>([]);
  readonly searchingFiles = signal<boolean>(false);

  readonly selectedFilePath = signal<string | null>(null);
  readonly filePreview = signal<FilePreview | null>(null);
  readonly filePreviewMode = signal<FilePreviewMode>("preview");
  readonly fileLoading = signal<boolean>(false);
  readonly fileError = signal<string | null>(null);
  readonly fileFindOpen = signal<boolean>(false);
  readonly fileFindQuery = signal<string>("");
  readonly fileFindCount = signal<number>(0);
  readonly fileFindCurrent = signal<number | null>(null);
  readonly fileWebViewReloadKey = signal<number>(0);

  // ── Changes tab (read-only git diff preview) ─────────────────────────────
  readonly changes = signal<WorkspaceChangesSnapshot | null>(null);
  readonly changesLoading = signal<boolean>(false);
  readonly changesError = signal<string | null>(null);

  readonly selectedChange = signal<GitChangeEntry | null>(null);
  readonly diffDetail = signal<FileDiffDetail | null>(null);
  readonly diffLoading = signal<boolean>(false);
  readonly diffError = signal<string | null>(null);
  readonly diffLayout = signal<DiffLayoutMode>("unified");

  private currentWorkspace: string | null = null;
  private dirSeq = 0;
  private searchSeq = 0;
  private fileSeq = 0;
  private changesSeq = 0;
  private diffSeq = 0;
  private searchDebounce: ReturnType<typeof setTimeout> | null = null;

  /** Total changed file count for TopBar / Changes tab badges. */
  changeCount(): number {
    return this.changes()?.files.length ?? 0;
  }

  /** Total active-session artifact count (tab is shown only when > 0). */
  artifactCount(): number {
    return artifactsStore.artifacts().length;
  }

  /** Synchronizes workspace root when the active project changes. */
  async syncWorkspace(workspacePath: string | null): Promise<void> {
    const normalized = workspacePath?.trim() || null;
    if (normalized === this.currentWorkspace) return;
    this.currentWorkspace = normalized;
    this.dirSeq += 1;
    this.searchSeq += 1;
    this.fileSeq += 1;
    this.changesSeq += 1;
    this.diffSeq += 1;

    batch(() => {
      this.workspacePath.set(normalized);
      this.dirEntries.set({});
      this.expandedDirs.set({});
      this.loadingDirs.set({});
      this.treeError.set(null);
      this.fileSearchQuery.set("");
      this.searchResults.set([]);
      this.searchingFiles.set(false);
      this.selectedFilePath.set(null);
      this.filePreview.set(null);
      this.fileLoading.set(false);
      this.fileError.set(null);
      this.fileFindOpen.set(false);
      this.fileFindQuery.set("");
      this.fileFindCount.set(0);
      this.fileFindCurrent.set(null);
      this.changes.set(null);
      this.changesError.set(null);
      this.selectedChange.set(null);
      this.diffDetail.set(null);
      this.diffLoading.set(false);
      this.diffError.set(null);
    });

    if (!normalized) return;

    await Promise.all([this.loadDir(""), this.refreshChanges()]);
  }

  /** Synchronizes session-scoped Artifacts and falls back cleanly if the new session has none. */
  async syncSession(sessionId: string | null): Promise<void> {
    const list = await artifactsStore.syncSession(sessionId);
    if (this.activeTab() === "artifacts" && list.length === 0) {
      this.activeTab.set("files");
    }
  }

  /** Updates panel visibility with the same native layout glide used by the left sidebar. */
  private setOpen(next: boolean): void {
    if (this.open() === next) return;
    animateLayout();
    this.open.set(next);
  }

  togglePanel(preferredTab?: InspectorTab): void {
    if (this.open()) {
      this.closePanel();
      return;
    }
    const target = preferredTab ?? this.activeTab();
    const resolved: InspectorTab =
      target === "artifacts" && this.artifactCount() === 0 ? "files" : target;
    this.openTab(resolved);
  }

  openTab(tab: InspectorTab): void {
    const resolved: InspectorTab =
      tab === "artifacts" && this.artifactCount() === 0 ? "files" : tab;
    batch(() => {
      this.activeTab.set(resolved);
      this.setOpen(true);
    });
    if (resolved === "files") {
      if (this.currentWorkspace && !this.dirEntries()[""]) {
        void this.loadDir("");
      }
    } else if (resolved === "changes") {
      void this.refreshChanges();
    } else if (resolved === "artifacts") {
      void artifactsStore.refresh();
    }
  }

  closePanel(): void {
    this.setOpen(false);
  }

  // ── Files actions ────────────────────────────────────────────────────────

  async loadDir(relDir: string): Promise<void> {
    const ws = this.currentWorkspace;
    if (!ws) return;
    const seq = this.dirSeq;
    this.loadingDirs.update((m) => ({ ...m, [relDir]: true }));
    if (relDir === "") this.treeError.set(null);

    try {
      const items = await WorkspaceFiles.listDir(ws, relDir || null);
      if (seq !== this.dirSeq || this.currentWorkspace !== ws) return;
      this.dirEntries.update((m) => ({ ...m, [relDir]: items }));
    } catch (err) {
      if (seq !== this.dirSeq || this.currentWorkspace !== ws) return;
      if (relDir === "") {
        this.treeError.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === this.dirSeq) {
        this.loadingDirs.update((m) => {
          const next = { ...m };
          delete next[relDir];
          return next;
        });
      }
    }
  }

  toggleDir(relDir: string): void {
    const nextOpen = !this.expandedDirs()[relDir];
    this.expandedDirs.update((m) => ({ ...m, [relDir]: nextOpen }));
    if (nextOpen && !this.dirEntries()[relDir]) {
      void this.loadDir(relDir);
    }
  }

  setFileSearch(query: string): void {
    this.fileSearchQuery.set(query);
    if (this.searchDebounce) {
      clearTimeout(this.searchDebounce);
      this.searchDebounce = null;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      this.searchSeq += 1;
      batch(() => {
        this.searchResults.set([]);
        this.searchingFiles.set(false);
      });
      return;
    }
    const ws = this.currentWorkspace;
    if (!ws) return;
    const seq = ++this.searchSeq;
    this.searchingFiles.set(true);
    this.searchDebounce = setTimeout(() => {
      this.searchDebounce = null;
      void WorkspaceFiles.searchFiles(ws, trimmed, 80)
        .then((items) => {
          if (seq !== this.searchSeq || this.currentWorkspace !== ws) return;
          this.searchResults.set(items);
        })
        .catch(() => {
          if (seq !== this.searchSeq) return;
          this.searchResults.set([]);
        })
        .finally(() => {
          if (seq === this.searchSeq) {
            this.searchingFiles.set(false);
          }
        });
    }, 110);
  }

  async refreshFiles(): Promise<void> {
    const ws = this.currentWorkspace;
    if (!ws) return;
    const expanded = Object.entries(this.expandedDirs())
      .filter(([, isOpen]) => isOpen)
      .map(([dir]) => dir);
    await Promise.all([this.loadDir(""), ...expanded.map((d) => this.loadDir(d))]);

    const currentFile = this.selectedFilePath();
    if (currentFile) {
      await this.openFile(currentFile, { keepFind: true });
    } else if (this.fileSearchQuery().trim().length > 0) {
      this.setFileSearch(this.fileSearchQuery());
    }
  }

  async openFile(
    relOrAbsPath: string,
    opts?: { keepFind?: boolean },
  ): Promise<void> {
    const ws = this.currentWorkspace;
    if (!ws) return;
    const seq = ++this.fileSeq;

    batch(() => {
      this.activeTab.set("files");
      this.setOpen(true);
      this.selectedFilePath.set(relOrAbsPath);
      this.fileLoading.set(true);
      this.fileError.set(null);
      if (!opts?.keepFind) {
        this.fileFindOpen.set(false);
        this.fileFindQuery.set("");
        this.fileFindCount.set(0);
        this.fileFindCurrent.set(null);
      }
    });

    try {
      const preview = await WorkspaceFiles.readPreview(ws, relOrAbsPath);
      if (seq !== this.fileSeq || this.currentWorkspace !== ws) return;
      batch(() => {
        this.selectedFilePath.set(preview.relPath);
        this.filePreview.set(preview);
        this.filePreviewMode.set(preview.kind === "code" ? "code" : "preview");
        this.fileError.set(null);
      });
    } catch (err) {
      if (seq !== this.fileSeq || this.currentWorkspace !== ws) return;
      batch(() => {
        this.filePreview.set(null);
        this.fileError.set(err instanceof Error ? err.message : String(err));
      });
    } finally {
      if (seq === this.fileSeq) {
        this.fileLoading.set(false);
      }
    }
  }

  backToFileTree(): void {
    this.fileSeq += 1;
    batch(() => {
      this.selectedFilePath.set(null);
      this.filePreview.set(null);
      this.fileLoading.set(false);
      this.fileError.set(null);
      this.fileFindOpen.set(false);
      this.fileFindQuery.set("");
      this.fileFindCount.set(0);
      this.fileFindCurrent.set(null);
    });
  }

  toggleFileFind(): void {
    const next = !this.fileFindOpen();
    batch(() => {
      this.fileFindOpen.set(next);
      if (!next) {
        this.fileFindQuery.set("");
        this.fileFindCount.set(0);
        this.fileFindCurrent.set(null);
      }
    });
  }

  reloadFileWebView(): void {
    this.fileWebViewReloadKey.update((k) => k + 1);
    const p = this.selectedFilePath();
    if (p) void this.openFile(p, { keepFind: true });
  }

  // ── Changes actions ──────────────────────────────────────────────────────

  async refreshChanges(): Promise<WorkspaceChangesSnapshot | null> {
    const ws = this.currentWorkspace;
    if (!ws) return null;
    const seq = ++this.changesSeq;
    this.changesLoading.set(true);

    try {
      const snap = await WorkspaceFiles.listChanges(ws);
      if (seq !== this.changesSeq || this.currentWorkspace !== ws) return this.changes();
      batch(() => {
        this.changes.set(snap);
        this.changesError.set(null);
      });

      const current = this.selectedChange();
      if (current) {
        const updated = snap.files.find((f) => f.relPath === current.relPath) ?? null;
        if (updated) {
          this.selectedChange.set(updated);
          if (this.open() && this.activeTab() === "changes") {
            void this.loadChangeDiff(updated);
          }
        } else {
          batch(() => {
            this.selectedChange.set(null);
            this.diffDetail.set(null);
            this.diffError.set(null);
          });
        }
      }
      return snap;
    } catch (err) {
      if (seq !== this.changesSeq || this.currentWorkspace !== ws) return this.changes();
      this.changesError.set(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (seq === this.changesSeq) {
        this.changesLoading.set(false);
      }
    }
  }

  async openChange(entry: GitChangeEntry): Promise<void> {
    batch(() => {
      this.activeTab.set("changes");
      this.setOpen(true);
      this.selectedChange.set(entry);
    });
    await this.loadChangeDiff(entry);
  }

  /** Jumps to a changed file by relative or absolute path (falling back to read-only file preview). */
  async openChangeForPath(relOrAbsPath: string): Promise<void> {
    const snap = (await this.refreshChanges()) ?? this.changes();
    const cleaned = relOrAbsPath.trim().replace(/\\/g, "/");
    const ws = this.currentWorkspace?.replace(/\\/g, "/") ?? "";
    const maybeRel =
      ws && cleaned.startsWith(`${ws}/`) ? cleaned.slice(ws.length + 1) : cleaned.replace(/^\.\//, "");

    const match = snap?.files.find(
      (f) => f.relPath === maybeRel || f.absPath.replace(/\\/g, "/") === cleaned,
    );
    if (match) {
      await this.openChange(match);
    } else {
      await this.openFile(relOrAbsPath);
    }
  }

  private async loadChangeDiff(entry: GitChangeEntry): Promise<void> {
    const ws = this.currentWorkspace;
    if (!ws) return;
    const seq = ++this.diffSeq;

    batch(() => {
      this.diffLoading.set(true);
      this.diffError.set(null);
    });

    try {
      const detail = await WorkspaceFiles.readChangeDiff(
        ws,
        entry.relPath,
        entry.oldPath ?? null,
        entry.status,
      );
      if (seq !== this.diffSeq || this.currentWorkspace !== ws) return;
      batch(() => {
        this.diffDetail.set(detail);
        this.diffError.set(null);
      });
    } catch (err) {
      if (seq !== this.diffSeq || this.currentWorkspace !== ws) return;
      batch(() => {
        this.diffDetail.set(null);
        this.diffError.set(err instanceof Error ? err.message : String(err));
      });
    } finally {
      if (seq === this.diffSeq) {
        this.diffLoading.set(false);
      }
    }
  }

  backToChangesList(): void {
    this.diffSeq += 1;
    batch(() => {
      this.selectedChange.set(null);
      this.diffDetail.set(null);
      this.diffLoading.set(false);
      this.diffError.set(null);
    });
    void this.refreshChanges();
  }

  // ── Artifacts actions (unified into the same right sidebar) ──────────────

  openArtifactsList(): boolean {
    if (artifactsStore.artifacts().length === 0) return false;
    artifactsStore.backToList();
    batch(() => {
      this.activeTab.set("artifacts");
      this.setOpen(true);
    });
    return true;
  }

  async openArtifact(id: string, version?: number | null): Promise<void> {
    batch(() => {
      this.activeTab.set("artifacts");
      this.setOpen(true);
    });
    await artifactsStore.openArtifact(id, version);
  }

  async onArtifactPublished(artifactId?: string | null, version?: number | null): Promise<void> {
    const list = await artifactsStore.refresh();
    if (!this.open() || this.activeTab() !== "artifacts") return;
    if (
      artifactId &&
      artifactsStore.selectedId() === artifactId &&
      list.some((item) => item.id === artifactId)
    ) {
      await artifactsStore.openArtifact(artifactId, version ?? null);
    }
  }

  async deleteArtifact(id: string): Promise<boolean> {
    const deleted = await artifactsStore.deleteArtifact(id);
    if (deleted && artifactsStore.artifacts().length === 0 && this.activeTab() === "artifacts") {
      this.activeTab.set("files");
    }
    return deleted;
  }

  async refreshActiveTab(): Promise<void> {
    const tab = this.activeTab();
    if (tab === "files") {
      await this.refreshFiles();
    } else if (tab === "changes") {
      await this.refreshChanges();
    } else {
      await artifactsStore.refresh();
    }
  }
}

export const inspectorStore = new InspectorStore();
