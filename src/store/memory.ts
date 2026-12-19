import { batch, signal } from "nsh";
import {
  Memory,
  type DreamRunResult,
  type MemoryNoteSummary,
  type MemoryOverview,
  type MemoryScopeSnapshot,
} from "nsp-native";
import { sessionStore } from "./session";

export type MemoryScopeKind = "global" | "project";
export type MemoryTab = "index" | "notes" | "rules";
export type MemoryCategory = "user" | "feedback" | "project" | "reference" | "general";

export interface NoteDraft {
  isNew: boolean;
  originalSlug: string | null;
  slug: string;
  title: string;
  category: MemoryCategory;
  description: string;
  body: string;
}

export const MEMORY_CATEGORIES: { value: MemoryCategory; label: string }[] = [
  { value: "user", label: "User" },
  { value: "feedback", label: "Feedback" },
  { value: "project", label: "Project" },
  { value: "reference", label: "Reference" },
  { value: "general", label: "General" },
];

export const GLOBAL_INDEX_STARTER = `# Global Memory

Keep this index under 200 lines / 25 KB. Link to detailed topic notes in \`notes/\`.

## Preferences
- Concise responses with verified results before reporting completion.

## Topic Notes
- Add pointers to notes created via \`memory_write\` or the Notes tab.
`;

export function projectIndexStarter(projectName: string): string {
  return `# ${projectName} Memory

Keep this index under 200 lines / 25 KB. Store architecture, build tips, and recurring corrections in \`notes/\`.

## Key Facts
- Workspace: ${projectName}

## Topic Notes
- Add pointers to project notes as you work.
`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 10 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
}

export function measureDraft(content: string): { lines: number; bytes: number } {
  const normalized = content.replace(/\r\n/g, "\n");
  const trimmed = normalized.trim();
  const withoutTrailing = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = trimmed.length === 0 ? 0 : withoutTrailing.split("\n").length;
  // Approximate UTF-8 byte count without relying on Node Buffer in the UI bundle.
  let bytes = 0;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return { lines, bytes };
}

function normalizeCategory(raw: string): MemoryCategory {
  const lower = raw.toLowerCase();
  if (
    lower === "user" ||
    lower === "feedback" ||
    lower === "project" ||
    lower === "reference" ||
    lower === "general"
  ) {
    return lower;
  }
  return "general";
}

function scopeKey(scope: MemoryScopeKind, projectPath: string | null): string {
  return scope === "global" ? "global" : `project:${projectPath ?? ""}`;
}

class MemoryStore {
  readonly overview = signal<MemoryOverview | null>(null);
  readonly activeScope = signal<MemoryScopeKind>("global");
  readonly activeProjectPath = signal<string | null>(null);
  readonly activeTab = signal<MemoryTab>("index");

  readonly snapshot = signal<MemoryScopeSnapshot | null>(null);
  readonly indexDraft = signal<string>("");
  readonly instructionsDraft = signal<string>("");

  readonly notesSearch = signal<string>("");
  readonly categoryFilter = signal<MemoryCategory | "all">("all");
  readonly editingNote = signal<NoteDraft | null>(null);

  readonly loading = signal<boolean>(false);
  readonly saving = signal<boolean>(false);
  readonly dreaming = signal<boolean>(false);
  readonly dreamingScopeKey = signal<string | null>(null);
  readonly lastDreamResult = signal<DreamRunResult | null>(null);
  readonly error = signal<string | null>(null);
  readonly feedback = signal<string | null>(null);

  private loadSeq = 0;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;

  private projectPaths(): string[] {
    return sessionStore.projects().map((p) => p.path);
  }

  private setTransientFeedback(message: string): void {
    if (this.feedbackTimer) clearTimeout(this.feedbackTimer);
    this.feedback.set(message);
    this.feedbackTimer = setTimeout(() => {
      this.feedback.set(null);
      this.feedbackTimer = null;
    }, 3500);
  }

  /** Refreshes global + per-project note counts & budget warnings for Sidebar & scope rail. */
  async refreshOverview(): Promise<void> {
    try {
      const ov = await Memory.overview(this.projectPaths());
      this.overview.set(ov);
    } catch {
      // Non-fatal startup scan error
    }
  }

  /** Opens the Memory view, focusing the active workspace project (or Global when none). */
  async onOpenMemory(): Promise<void> {
    this.error.set(null);
    const activeWs = sessionStore.workspace()?.path ?? null;
    const currentSnap = this.snapshot();
    void this.refreshOverview();

    if (!currentSnap) {
      if (activeWs) {
        await this.selectScope("project", activeWs);
      } else {
        await this.selectScope("global", null);
      }
      return;
    }

    // Refresh currently viewed scope cleanly.
    await this.selectScope(this.activeScope(), this.activeProjectPath(), { preserveTab: true });
  }

  /** Switches active scope (`global` or `project`) and hydrates `MEMORY.md`, notes, and rules. */
  async selectScope(
    scope: MemoryScopeKind,
    projectPath: string | null = null,
    options?: { preserveTab?: boolean },
  ): Promise<void> {
    const seq = ++this.loadSeq;
    const normalizedPath = scope === "project" ? projectPath : null;

    batch(() => {
      this.activeScope.set(scope);
      this.activeProjectPath.set(normalizedPath);
      this.editingNote.set(null);
      this.error.set(null);
      this.loading.set(true);
      if (!options?.preserveTab) {
        this.lastDreamResult.set(null);
      }
    });

    try {
      const snap = await Memory.loadScope(scope, normalizedPath);
      if (seq !== this.loadSeq) return;
      batch(() => {
        this.snapshot.set(snap);
        this.indexDraft.set(snap.indexContent);
        this.instructionsDraft.set(snap.instructions.content);
        this.loading.set(false);
      });
    } catch (err) {
      if (seq !== this.loadSeq) return;
      batch(() => {
        this.loading.set(false);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
    }
  }

  /** Refreshes active snapshot and overview from disk (e.g. after Pi invokes a `memory_*` tool). */
  async refreshLive(): Promise<void> {
    await this.refreshOverview();
    const snap = this.snapshot();
    if (!snap) return;
    const scope = this.activeScope();
    const proj = this.activeProjectPath();
    const indexDirty = this.isIndexDirty();
    const instrDirty = this.isInstructionsDirty();
    try {
      const next = await Memory.loadScope(scope, proj);
      // Verify scope hasn't changed while awaiting.
      if (this.activeScope() !== scope || this.activeProjectPath() !== proj) return;
      batch(() => {
        this.snapshot.set(next);
        if (!indexDirty) this.indexDraft.set(next.indexContent);
        if (!instrDirty) this.instructionsDraft.set(next.instructions.content);
      });
    } catch {
      // Ignore transient refresh error
    }
  }

  isIndexDirty(): boolean {
    const snap = this.snapshot();
    if (!snap) return false;
    return this.indexDraft().replace(/\r\n/g, "\n").trimEnd() !== snap.indexContent.replace(/\r\n/g, "\n").trimEnd();
  }

  isInstructionsDirty(): boolean {
    const snap = this.snapshot();
    if (!snap) return false;
    return (
      this.instructionsDraft().replace(/\r\n/g, "\n").trimEnd() !==
      snap.instructions.content.replace(/\r\n/g, "\n").trimEnd()
    );
  }

  revertIndex(): void {
    const snap = this.snapshot();
    if (snap) this.indexDraft.set(snap.indexContent);
  }

  insertStarterIndex(): void {
    const scope = this.activeScope();
    const snap = this.snapshot();
    const starter =
      scope === "global"
        ? GLOBAL_INDEX_STARTER
        : projectIndexStarter(snap?.projectName || "Project");
    this.indexDraft.set(starter);
  }

  async saveIndex(): Promise<boolean> {
    if (this.saving()) return false;
    const scope = this.activeScope();
    const proj = this.activeProjectPath();
    this.saving.set(true);
    this.error.set(null);
    try {
      const updated = await Memory.saveIndex(scope, proj, this.indexDraft());
      batch(() => {
        this.snapshot.set(updated);
        this.indexDraft.set(updated.indexContent);
        this.saving.set(false);
      });
      this.setTransientFeedback("Saved MEMORY.md");
      void this.refreshOverview();
      return true;
    } catch (err) {
      batch(() => {
        this.saving.set(false);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
      return false;
    }
  }

  revertInstructions(): void {
    const snap = this.snapshot();
    if (snap) this.instructionsDraft.set(snap.instructions.content);
  }

  async saveInstructions(): Promise<boolean> {
    if (this.saving()) return false;
    const scope = this.activeScope();
    const proj = this.activeProjectPath();
    this.saving.set(true);
    this.error.set(null);
    try {
      const updatedInstr = await Memory.saveInstructions(scope, proj, this.instructionsDraft());
      const cur = this.snapshot();
      batch(() => {
        if (cur) {
          this.snapshot.set({ ...cur, instructions: updatedInstr });
        }
        this.instructionsDraft.set(updatedInstr.content);
        this.saving.set(false);
      });
      this.setTransientFeedback(`Saved ${updatedInstr.kind}`);
      return true;
    } catch (err) {
      batch(() => {
        this.saving.set(false);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
      return false;
    }
  }

  startNewNote(): void {
    const scope = this.activeScope();
    this.error.set(null);
    this.editingNote.set({
      isNew: true,
      originalSlug: null,
      slug: "",
      title: "",
      category: scope === "global" ? "user" : "project",
      description: "",
      body: "",
    });
  }

  async openNote(note: MemoryNoteSummary): Promise<void> {
    const scope = this.activeScope();
    const proj = this.activeProjectPath();
    this.error.set(null);
    try {
      const detail = await Memory.readNote(scope, proj, note.slug);
      this.editingNote.set({
        isNew: false,
        originalSlug: detail.slug,
        slug: detail.slug,
        title: detail.title,
        category: normalizeCategory(detail.category),
        description: detail.description,
        body: detail.body,
      });
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  updateNoteDraft(patch: Partial<NoteDraft>): void {
    const cur = this.editingNote();
    if (!cur) return;
    this.editingNote.set({ ...cur, ...patch });
  }

  closeNoteEditor(): void {
    this.editingNote.set(null);
    this.error.set(null);
  }

  async saveNoteDraft(): Promise<boolean> {
    const draft = this.editingNote();
    if (!draft || this.saving()) return false;
    const title = draft.title.trim();
    const slug = draft.slug.trim() || title;
    if (!slug) {
      this.error.set("Give the note a title or slug before saving.");
      return false;
    }
    const scope = this.activeScope();
    const proj = this.activeProjectPath();
    this.saving.set(true);
    this.error.set(null);
    try {
      const saved = await Memory.saveNote(
        scope,
        proj,
        slug,
        title || slug,
        draft.category,
        draft.description.trim(),
        draft.body,
      );
      // If the user renamed an existing note's slug, clean up the old file.
      if (!draft.isNew && draft.originalSlug && draft.originalSlug !== saved.slug) {
        await Memory.deleteNote(scope, proj, draft.originalSlug).catch(() => {});
      }
      const nextSnap = await Memory.loadScope(scope, proj);
      batch(() => {
        this.snapshot.set(nextSnap);
        this.editingNote.set(null);
        this.saving.set(false);
      });
      this.setTransientFeedback(`Saved note "${saved.title}"`);
      void this.refreshOverview();
      return true;
    } catch (err) {
      batch(() => {
        this.saving.set(false);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
      return false;
    }
  }

  async deleteNote(slug: string): Promise<boolean> {
    if (this.saving()) return false;
    const scope = this.activeScope();
    const proj = this.activeProjectPath();
    this.saving.set(true);
    this.error.set(null);
    try {
      await Memory.deleteNote(scope, proj, slug);
      const nextSnap = await Memory.loadScope(scope, proj);
      const curDraft = this.editingNote();
      batch(() => {
        this.snapshot.set(nextSnap);
        if (curDraft && (curDraft.originalSlug === slug || curDraft.slug === slug)) {
          this.editingNote.set(null);
        }
        this.saving.set(false);
      });
      this.setTransientFeedback(`Deleted note "${slug}"`);
      void this.refreshOverview();
      return true;
    } catch (err) {
      batch(() => {
        this.saving.set(false);
        this.error.set(err instanceof Error ? err.message : String(err));
      });
      return false;
    }
  }

  /** Runs an offline Dreaming consolidation pass on the specified (or active) scope. */
  async runDream(
    targetScope?: MemoryScopeKind,
    targetProjectPath?: string | null,
  ): Promise<DreamRunResult | null> {
    if (this.dreaming()) return null;
    const scope = targetScope ?? this.activeScope();
    const projectPath = scope === "project" ? (targetProjectPath ?? this.activeProjectPath()) : null;
    const key = scopeKey(scope, projectPath);

    batch(() => {
      this.dreaming.set(true);
      this.dreamingScopeKey.set(key);
      this.error.set(null);
      this.lastDreamResult.set(null);
    });

    try {
      const res = await Memory.runDream(scope, projectPath, this.projectPaths());
      await this.refreshOverview();

      // If this scope is currently loaded in MemoryView, reload it so consolidated notes appear immediately.
      if (this.activeScope() === scope && this.activeProjectPath() === projectPath) {
        const nextSnap = await Memory.loadScope(scope, projectPath).catch(() => null);
        batch(() => {
          if (nextSnap) {
            this.snapshot.set(nextSnap);
            this.indexDraft.set(nextSnap.indexContent);
            this.instructionsDraft.set(nextSnap.instructions.content);
          }
          this.lastDreamResult.set(res);
          this.dreaming.set(false);
          this.dreamingScopeKey.set(null);
          if (!res.ok && res.error) {
            this.error.set(res.error);
          }
        });
      } else {
        batch(() => {
          this.lastDreamResult.set(res);
          this.dreaming.set(false);
          this.dreamingScopeKey.set(null);
        });
      }

      if (res.ok) {
        this.setTransientFeedback("Dream consolidation complete");
      }
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      batch(() => {
        this.dreaming.set(false);
        this.dreamingScopeKey.set(null);
        this.error.set(msg);
      });
      return { ok: false, record: null, output: "", error: msg };
    }
  }

  statForProject(projectPath: string): { noteCount: number; indexLines: number; overBudget: boolean } {
    const ov = this.overview();
    const found = ov?.projects.find((p) => p.projectPath === projectPath);
    if (!found) return { noteCount: 0, indexLines: 0, overBudget: false };
    return {
      noteCount: found.noteCount,
      indexLines: found.indexLines,
      overBudget: found.overBudget,
    };
  }
}

export const memoryStore = new MemoryStore();
