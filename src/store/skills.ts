import { batch, signal } from "nsh";
import {
  Skills,
  Workspace,
  type SkillDetail,
  type SkillLocations,
  type SkillRecord,
} from "nsp-native";
import { sessionStore } from "./session";

export type SkillSourceFilter = "all" | "agents" | "pi" | "project" | "builtin" | "custom";
export type SkillRightPaneMode = "detail" | "create" | "import";
export type SkillTargetDir = "agents-global" | "pi-global" | "agents-project" | "pi-project";

export interface SkillFeedback {
  tone: "info" | "success" | "danger";
  text: string;
  suggestReload?: boolean;
}

class SkillsStore {
  readonly skills = signal<SkillRecord[]>([]);
  readonly locations = signal<SkillLocations | null>(null);
  readonly loading = signal<boolean>(false);
  readonly busyKey = signal<string | null>(null);

  readonly filter = signal<string>("");
  readonly sourceFilter = signal<SkillSourceFilter>("all");
  readonly paneMode = signal<SkillRightPaneMode>("detail");

  readonly selectedPath = signal<string | null>(null);
  readonly selectedDetail = signal<SkillDetail | null>(null);
  readonly detailLoading = signal<boolean>(false);
  readonly viewMode = signal<"preview" | "edit">("preview");
  readonly editDraft = signal<string>("");

  readonly feedback = signal<SkillFeedback | null>(null);

  private cwd(): string | null {
    return sessionStore.workspace()?.path ?? null;
  }

  async refresh(preserveSelection = true): Promise<void> {
    this.loading.set(true);
    try {
      const snap = await Skills.scan(this.cwd());
      const prevPath = preserveSelection ? this.selectedPath() : null;
      const nextSelected =
        (prevPath && snap.skills.find((s) => s.filePath === prevPath)) ||
        snap.skills[0] ||
        null;

      batch(() => {
        this.skills.set(snap.skills);
        this.locations.set(snap.locations);
        this.selectedPath.set(nextSelected?.filePath ?? null);
      });

      if (nextSelected && this.paneMode() === "detail") {
        await this.loadDetail(nextSelected.filePath);
      } else if (!nextSelected) {
        batch(() => {
          this.selectedDetail.set(null);
          this.editDraft.set("");
        });
      }
    } catch (err) {
      this.feedback.set({
        tone: "danger",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.loading.set(false);
    }
  }

  async selectSkill(skill: SkillRecord): Promise<void> {
    batch(() => {
      this.paneMode.set("detail");
      this.selectedPath.set(skill.filePath);
      this.viewMode.set("preview");
    });
    await this.loadDetail(skill.filePath);
  }

  private async loadDetail(filePath: string): Promise<void> {
    this.detailLoading.set(true);
    try {
      const detail = await Skills.read(filePath, this.cwd());
      if (this.selectedPath() !== filePath) return;
      batch(() => {
        this.selectedDetail.set(detail);
        this.editDraft.set(detail.content);
      });
    } catch {
      if (this.selectedPath() === filePath) {
        this.selectedDetail.set(null);
      }
    } finally {
      this.detailLoading.set(false);
    }
  }

  openCreateForm(): void {
    batch(() => {
      this.feedback.set(null);
      this.paneMode.set("create");
    });
  }

  openImportForm(): void {
    batch(() => {
      this.feedback.set(null);
      this.paneMode.set("import");
    });
  }

  cancelForm(): void {
    this.paneMode.set("detail");
    const cur = this.selectedPath();
    if (cur && !this.selectedDetail()) {
      void this.loadDetail(cur);
    }
  }

  async pickLocalFolder(): Promise<string | null> {
    try {
      const picked = await Workspace.pickDirectory(this.locations()?.agentsGlobalDir ?? this.cwd());
      return picked?.path ?? null;
    } catch {
      return null;
    }
  }

  async toggleEnabled(skill: SkillRecord): Promise<void> {
    if (skill.source === "builtin") return;
    const key = `toggle:${skill.filePath}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Skills.setEnabled(
        skill.filePath,
        skill.scope,
        !skill.enabled,
        this.cwd(),
      );
      if (res.ok) {
        await this.refresh(true);
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
      } else {
        this.feedback.set({
          tone: "danger",
          text: res.error || `Failed to update "${skill.name}".`,
        });
      }
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async saveSelectedEdit(): Promise<boolean> {
    const detail = this.selectedDetail();
    if (!detail || !detail.record.editable) return false;
    const key = `save:${detail.record.filePath}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Skills.saveContent(
        detail.record.filePath,
        this.editDraft(),
        this.cwd(),
      );
      if (res.ok) {
        await this.refresh(true);
        this.viewMode.set("preview");
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || "Failed to save SKILL.md.",
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async createSkill(input: {
    name: string;
    description: string;
    body: string;
    target: SkillTargetDir;
  }): Promise<boolean> {
    const key = "create";
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Skills.createSkill(
        input.name,
        input.description,
        input.body,
        input.target,
        this.cwd(),
      );
      if (res.ok) {
        batch(() => {
          this.paneMode.set("detail");
          this.viewMode.set("preview");
          if (res.skill) this.selectedPath.set(res.skill.filePath);
        });
        await this.refresh(true);
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || "Failed to create skill.",
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async importLocal(input: {
    sourcePath: string;
    mode: "copy" | "link";
    target: SkillTargetDir;
  }): Promise<boolean> {
    const key = "import-local";
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Skills.importLocal(
        input.sourcePath,
        input.mode,
        input.target,
        this.cwd(),
      );
      if (res.ok) {
        batch(() => {
          this.paneMode.set("detail");
          this.viewMode.set("preview");
          if (res.skill) this.selectedPath.set(res.skill.filePath);
        });
        await this.refresh(true);
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || "Failed to import local skill.",
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async importGit(input: { repoUrl: string; target: SkillTargetDir }): Promise<boolean> {
    const key = "import-git";
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Skills.importGit(input.repoUrl, input.target, this.cwd());
      if (res.ok) {
        batch(() => {
          this.paneMode.set("detail");
          this.viewMode.set("preview");
          if (res.skill) this.selectedPath.set(res.skill.filePath);
        });
        await this.refresh(true);
        this.feedback.set({
          tone: "success",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || "Failed to import skills from Git repository.",
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async removeSkill(skill: SkillRecord): Promise<boolean> {
    if (!skill.removable) return false;
    const key = `remove:${skill.filePath}`;
    this.busyKey.set(key);
    this.feedback.set(null);
    try {
      const res = await Skills.removeSkill(
        skill.filePath,
        skill.source,
        skill.mountEntry ?? null,
        this.cwd(),
      );
      if (res.ok) {
        if (this.selectedPath() === skill.filePath) {
          this.selectedPath.set(null);
        }
        await this.refresh(true);
        this.feedback.set({
          tone: "info",
          text: res.message,
          suggestReload: sessionStore.connection() === "connected",
        });
        return true;
      }
      this.feedback.set({
        tone: "danger",
        text: res.error || `Failed to remove "${skill.name}".`,
      });
      return false;
    } finally {
      if (this.busyKey() === key) this.busyKey.set(null);
    }
  }

  async reloadPi(): Promise<void> {
    const ws = sessionStore.workspace();
    if (!ws) return;
    this.busyKey.set("reload:pi");
    try {
      const activeFile = sessionStore.activeSessionFile();
      await sessionStore.openWorkspace(ws.path, {
        sessionPath: activeFile ?? undefined,
        promote: false,
      });
      this.feedback.set({
        tone: "success",
        text: "Reloaded Pi with updated skills.",
        suggestReload: false,
      });
    } finally {
      if (this.busyKey() === "reload:pi") this.busyKey.set(null);
    }
  }
}

export const skillsStore = new SkillsStore();
