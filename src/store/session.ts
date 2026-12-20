import { batch, setColorScheme, signal, Storage } from "nsh";
import {
  PiClient,
  Sessions,
  Sync,
  Workspace,
  type DirectoryInfo,
  type PiProcessStatus,
  type ProjectGroup,
  type SessionSummary,
} from "nsp-native";
import { bi, i18n } from "../i18n";

i18n.registerSystemLocaleDetector(() => (Workspace.systemLocale() === "zh" ? "zh" : "en"));
import { MAX_IMAGE_ATTACHMENTS, toPiRpcImages } from "../lib/images";
import {
  extractActiveBranchUserEntries,
  extractImageAttachments,
  extractTextContent,
  formatModelName,
  hydrateMessagesToTranscript,
  modelKey,
  parseAskUserQuestions,
  parseModelKey,
  type AppearanceMode,
  type AskUserQuestion,
  type AssistantMessageItem,
  type BranchUserEntry,
  type ConnectionState,
  type ExtensionUiRequest,
  type ImageAttachment,
  type PiModel,
  type ProjectEntry,
  type QuestionnaireContext,
  type RedoHistoryPoint,
  type RpcResponseRecord,
  type SessionEntry,
  type SessionStats,
  type SlashCommandItem,
  type SlashCommandSource,
  type ThinkingLevel,
  type ToolExecutionItem,
  type TranscriptItem,
  type WorkspaceEntry,
} from "../pi/types";
import { animateLayout } from "../ui";

const STORAGE_ADDED_PROJECTS = "nsp.projects.v2";
const STORAGE_LAST_WORKSPACE = "nsp.lastWorkspace.v2";
const STORAGE_APPEARANCE = "nsp.appearance.v1";

interface PendingRequest {
  command: string;
  resolve: (data: Record<string, unknown> | undefined) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_STATS: SessionStats = {
  userMessages: 0,
  assistantMessages: 0,
  toolCalls: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  cost: 0,
};

function builtinWorkflowCommands(): SlashCommandItem[] {
  return [
    {
      name: "goal",
      argsHint: bi("<objective>", "<目标>"),
      description: bi(
        "Work autonomously until a goal is fully achieved and verified",
        "自主持续执行，直到目标完全达成并通过验证",
      ),
      source: "workflow",
      takesArgs: true,
    },
    {
      name: "plan",
      argsHint: bi("<task>", "<任务>"),
      description: bi(
        "Inspect the codebase and draft a step-by-step plan before editing",
        "先分析代码库并制定分步计划，再动手修改",
      ),
      source: "workflow",
      takesArgs: true,
    },
    {
      name: "review",
      argsHint: bi("[focus]", "[关注点]"),
      description: bi(
        "Review recent changes for bugs, edge cases, and test coverage",
        "审查近期代码变更，排查缺陷、边界情况与测试覆盖",
      ),
      source: "workflow",
      takesArgs: true,
    },
  ];
}

function builtinClientCommands(): SlashCommandItem[] {
  return [
    {
      name: "new",
      description: bi("Start a fresh session in the current project", "在当前项目中新建会话"),
      source: "client",
    },
    {
      name: "fork",
      description: bi("Fork into a new session from the current turn", "从当前轮次分支出新会话"),
      source: "client",
    },
    {
      name: "undo",
      description: bi(
        "Undo the last turn in this session and restore its prompt to the composer",
        "撤销上一轮对话并将其输入恢复到输入框",
      ),
      source: "client",
    },
    {
      name: "redo",
      description: bi("Restore the last undone turn in this session", "重做最近一次撤销的轮次"),
      source: "client",
    },
    {
      name: "compact",
      description: bi("Compact conversation context to free tokens", "压缩对话上下文以释放 Token"),
      source: "client",
    },
    {
      name: "name",
      argsHint: bi("<title>", "<标题>"),
      description: bi("Rename the current session", "重命名当前会话"),
      source: "client",
      takesArgs: true,
    },
    {
      name: "thinking",
      argsHint: bi("<level>", "<强度>"),
      description: bi(
        "Change reasoning effort level (off, low, medium, high)",
        "切换思考强度（off / low / medium / high）",
      ),
      source: "client",
      takesArgs: true,
    },
    {
      name: "reload",
      description: bi(
        "Restart Pi to reload extensions, skills, and MCP servers",
        "重启 Pi 以重新加载扩展、技能和 MCP 服务",
      ),
      source: "client",
    },
    {
      name: "bot",
      description: bi(
        "Open the Always-On Bot (Timeline, Schedules, Activity, Memory)",
        "打开常驻 Bot（时间线、定时任务、运行日志、记忆）",
      ),
      source: "client",
    },
    {
      name: "memory",
      description: bi(
        "Open cross-session Memory inside Bot (Global & Project MEMORY.md, notes, rules)",
        "在 Bot 中打开跨会话记忆（全局与项目 MEMORY.md、笔记、规则）",
      ),
      source: "client",
    },
    {
      name: "dream",
      argsHint: "[global|project]",
      description: bi(
        "Run offline memory consolidation (Dreaming) over recent sessions",
        "针对近期会话执行离线记忆整理（Dream）",
      ),
      source: "client",
      takesArgs: true,
    },
    {
      name: "files",
      description: bi("Open read-only workspace Files preview panel", "打开右侧工作区文件只读预览"),
      source: "client",
    },
    {
      name: "changes",
      description: bi("Open Git Changes diff preview panel", "打开右侧 Git 变更 Diff 预览"),
      source: "client",
    },
    {
      name: "artifacts",
      description: bi("Open this session's Artifacts list in the right panel", "打开右侧当前会话的成果列表"),
      source: "client",
    },
    {
      name: "plugins",
      description: bi("Open Pi plugins & skills workbench", "打开 Pi 插件与技能管理"),
      source: "client",
    },
    {
      name: "skills",
      description: bi(
        "Manage external .agents/skills, .pi/skills, and built-in skills",
        "管理外部 .agents/skills、.pi/skills 与内建技能",
      ),
      source: "client",
    },
    {
      name: "settings",
      description: bi(
        "Open Settings (General, Providers, MCP, Shortcuts)",
        "打开设置（通用、模型商、MCP、快捷键）",
      ),
      source: "client",
    },
  ];
}

function expandWorkflowPrompt(name: string, args: string): string {
  switch (name) {
    case "goal":
      return [
        `Goal: ${args}`,
        "",
        "Work autonomously and thoroughly until this goal is completely achieved and verified.",
        "- Inspect the relevant files and understand existing conventions first.",
        "- Break the goal into concrete steps and implement all required changes cleanly.",
        "- Run typechecks, builds, and tests to verify every requirement and fix any failures.",
        "- Do not stop halfway; conclude with a concise summary of changes and verification results.",
      ].join("\n");
    case "plan":
      return [
        `Task: ${args}`,
        "",
        "Before modifying any files, inspect the relevant code and produce a concise, step-by-step implementation plan covering files to change, key design decisions, edge cases, and verification steps. Wait for confirmation before editing.",
      ].join("\n");
    case "review":
      return args
        ? `Review the following focus area for bugs, regressions, edge cases, and missing tests: ${args}`
        : "Review the current git status and recent changes in this repository. Flag any bugs, regressions, edge cases, or missing tests, ordered by severity.";
    default:
      return args;
  }
}

function toWorkspaceEntry(info: DirectoryInfo): WorkspaceEntry {
  return {
    path: info.path,
    name: info.name,
    isGit: info.isGit,
    gitBranch: info.gitBranch ?? null,
  };
}

function toSessionEntry(summary: SessionSummary): SessionEntry {
  return {
    id: summary.id,
    path: summary.path,
    cwd: summary.cwd,
    name: summary.name ?? null,
    firstMessage: summary.firstMessage,
    parentSessionPath: summary.parentSessionPath ?? null,
    createdMs: summary.createdMs,
    modifiedMs: summary.modifiedMs,
    messageCount: summary.messageCount,
  };
}

class SessionStore {
  // UI & Workspace State
  readonly connection = signal<ConnectionState>("idle");
  readonly errorBanner = signal<string | null>(null);
  readonly workspace = signal<WorkspaceEntry | null>(null);
  readonly projects = signal<ProjectEntry[]>([]);
  readonly expandedProjects = signal<Record<string, boolean>>({});
  readonly sidebarOpen = signal<boolean>(true);
  readonly sidebarFilter = signal<string>("");
  readonly isLoadingSessions = signal<boolean>(false);
  readonly isSwitchingSession = signal<boolean>(false);
  readonly appearance = signal<AppearanceMode>("system");

  // Model & Thinking State
  readonly models = signal<PiModel[]>([]);
  readonly currentModel = signal<PiModel | null>(null);
  readonly thinkingLevels = signal<ThinkingLevel[]>(["off"]);
  readonly thinkingLevel = signal<ThinkingLevel>("off");

  // Conversation & Streaming State
  readonly items = signal<TranscriptItem[]>([]);
  readonly isStreaming = signal<boolean>(false);
  readonly isCompacting = signal<boolean>(false);
  readonly isMutatingHistory = signal<boolean>(false);
  readonly liveActivity = signal<string | null>(null);
  readonly steeringQueue = signal<string[]>([]);
  readonly followUpQueue = signal<string[]>([]);
  readonly stats = signal<SessionStats>(DEFAULT_STATS);
  readonly sessionName = signal<string | null>(null);
  readonly activeSessionId = signal<string | null>(null);
  readonly activeSessionFile = signal<string | null>(null);
  readonly activeLeafId = signal<string | null>(null);
  readonly activeLeafIsUser = signal<boolean>(false);
  readonly branchUserEntries = signal<BranchUserEntry[]>([]);
  readonly redoStack = signal<RedoHistoryPoint[]>([]);

  // Composer, Slash Commands & Extension UI State
  readonly draft = signal<string>("");
  readonly pendingImages = signal<ImageAttachment[]>([]);
  readonly expandedCards = signal<Record<string, boolean>>({});
  readonly copiedId = signal<string | null>(null);
  readonly piCommands = signal<SlashCommandItem[]>([]);
  readonly extensionUiQueue = signal<ExtensionUiRequest[]>([]);
  readonly slashMenuOpen = signal<boolean>(false);
  readonly composerFocusSeq = signal<number>(0);

  private uiHandlers: {
    openSettings?: () => void;
    openPlugins?: () => void;
    openSkills?: () => void;
    openFiles?: () => void;
    openChanges?: () => void;
    openArtifacts?: () => boolean;
    openBot?: (tab?: "timeline" | "schedules" | "activity" | "memory") => void;
    openMemory?: () => void;
    onMemoryMutated?: () => void;
    onTimerMutated?: () => void;
    onSessionDispatched?: (projectPath?: string | null) => void;
    onArtifactPublished?: (artifactId?: string | null, version?: number | null) => void;
    onWorkspaceMutated?: () => void;
    runDream?: (scopeArg: string) => Promise<{ ok: boolean; summary: string } | null>;
  } = {};
  private addedPaths: string[] = [];
  private client: PiClient | null = null;
  private stopRecord: (() => void) | null = null;
  private stopStatus: (() => void) | null = null;
  private pending = new Map<string, PendingRequest>();
  private reqCounter = 0;
  private itemCounter = 0;
  private switchSeq = 0;
  private activeAssistantId: string | null = null;
  private activeQuestionnaire: { toolCallId: string; questions: AskUserQuestion[] } | null = null;
  private lastOptimisticUserText: string | null = null;
  private initialized = false;
  private piBinaryOverride: string | null = null;
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  /** Sets an optional custom `pi` executable path override used when starting Pi RPC processes. */
  setPiBinaryOverride(path: string | null): void {
    const trimmed = path?.trim() ?? "";
    this.piBinaryOverride = trimmed.length > 0 ? trimmed : null;
  }

  /** Returns the active custom `pi` executable path override, or `null` for default resolution. */
  getPiBinaryOverride(): string | null {
    return this.piBinaryOverride;
  }

  /** Initializes persisted preferences and restores ONLY explicitly added projects. */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    try {
      await i18n.initialize();

      const savedAppearance = await Storage.getItem(STORAGE_APPEARANCE);
      if (savedAppearance === "light" || savedAppearance === "dark" || savedAppearance === "system") {
        this.appearance.set(savedAppearance);
        setColorScheme(savedAppearance);
      }

      const savedProjects = await Storage.getItem(STORAGE_ADDED_PROJECTS);
      if (savedProjects) {
        const parsed = JSON.parse(savedProjects) as unknown;
        if (Array.isArray(parsed)) {
          this.addedPaths = parsed.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
        }
      }
      this.syncKnownProjectsRegistry();

      if (this.addedPaths.length === 0) {
        return;
      }

      const lastCwd = await Storage.getItem(STORAGE_LAST_WORKSPACE);
      const initialCwd =
        lastCwd && this.addedPaths.includes(lastCwd) ? lastCwd : this.addedPaths[0];
      await this.openWorkspace(initialCwd, { promote: false });
    } catch (err) {
      this.connection.set("error");
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
      await this.refreshProjects();
    }
  }

  /** Connects (or reconnects) Pi RPC in the given directory, optionally opening a specific session file. */
  async openWorkspace(
    path: string,
    options?: { session?: SessionEntry; sessionPath?: string; promote?: boolean },
  ): Promise<boolean> {
    const seq = ++this.switchSeq;
    const targetSession = options?.session ?? null;
    const targetSessionPath = targetSession?.path ?? options?.sessionPath ?? null;
    const switchingToSession = Boolean(targetSessionPath);

    batch(() => {
      this.errorBanner.set(null);
      this.connection.set("connecting");
      this.isSwitchingSession.set(switchingToSession);
      this.liveActivity.set(switchingToSession ? "Loading session…" : "Connecting to Pi…");
    });
    this.rejectAllPending("Switched workspace");

    const client = this.ensureClient();
    try {
      const info = await client.start(path, this.piBinaryOverride);
      if (seq !== this.switchSeq) return false;
      const entry = toWorkspaceEntry(info);

      batch(() => {
        this.workspace.set(entry);
        this.items.set([]);
        this.activeAssistantId = null;
        this.isStreaming.set(false);
        this.isCompacting.set(false);
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
        this.stats.set(DEFAULT_STATS);
        // Preserve target session identity while Pi boots and loads the session file so the
        // sidebar highlights the clicked session immediately without flashing a draft row.
        this.sessionName.set(targetSession?.name ?? null);
        this.activeSessionId.set(targetSession?.id ?? null);
        this.activeSessionFile.set(targetSessionPath);
        this.activeLeafId.set(null);
        this.activeLeafIsUser.set(false);
        this.branchUserEntries.set([]);
        this.redoStack.set([]);
        this.isMutatingHistory.set(false);
        this.expandedCards.set({});
        this.extensionUiQueue.set([]);
        this.activeQuestionnaire = null;
        this.expandedProjects.update((map) => ({ ...map, [entry.path]: true }));
        this.projects.update((list) => {
          if (list.some((p) => p.path === entry.path)) return list;
          const seed: ProjectEntry = {
            path: entry.path,
            name: entry.name,
            isGit: entry.isGit,
            gitBranch: entry.gitBranch,
            lastActivityMs: Date.now(),
            sessionCount: 0,
            sessionsLoaded: false,
            sessions: [],
            pinned: true,
          };
          return [seed, ...list];
        });
      });

      this.recordPinnedProject(entry, options?.promote !== false);

      if (targetSessionPath) {
        const res = await this.rpc("switch_session", { sessionPath: targetSessionPath });
        if (seq !== this.switchSeq) return false;
        if (res?.cancelled !== true) {
          await this.loadTranscriptFromRpc(seq);
        }
      }

      if (seq !== this.switchSeq) return false;
      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return false;

      batch(() => {
        this.connection.set("connected");
        this.isSwitchingSession.set(false);
        this.liveActivity.set(null);
      });

      this.requestComposerFocus();
      void this.refreshProjects();
      return true;
    } catch (err) {
      if (seq !== this.switchSeq) return false;
      const msg = err instanceof Error ? err.message : String(err);
      batch(() => {
        this.connection.set("error");
        this.isSwitchingSession.set(false);
        this.liveActivity.set(null);
        this.errorBanner.set(msg);
      });
      return false;
    }
  }

  /** Opens the OS native directory chooser dialog and adds/opens that project. */
  async pickWorkspaceFolder(): Promise<void> {
    try {
      const current = this.workspace()?.path ?? null;
      const picked = await Workspace.pickDirectory(current);
      if (picked) {
        await this.openWorkspace(picked.path);
      }
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Reconnects to the active workspace directory (no-op when no project is added). */
  async reconnect(): Promise<void> {
    const cwd = this.workspace()?.path ?? this.addedPaths[0];
    if (!cwd) return;
    await this.openWorkspace(cwd, { promote: false });
  }

  /** Starts a fresh Pi session in the current workspace (or switches to `projectPath` first). */
  async newSession(projectPath?: string): Promise<void> {
    const currentPath = this.workspace()?.path;
    if (projectPath && projectPath !== currentPath) {
      await this.openWorkspace(projectPath, { promote: false });
      return;
    }

    if (this.connection() !== "connected") {
      await this.reconnect();
      return;
    }

    const seq = ++this.switchSeq;
    try {
      if (this.isStreaming()) {
        await this.rpc("abort").catch(() => {});
      }
      if (seq !== this.switchSeq) return;

      const data = await this.rpc("new_session");
      if (seq !== this.switchSeq) return;
      if (data?.cancelled === true) return;

      batch(() => {
        this.items.set([]);
        this.activeAssistantId = null;
        this.isStreaming.set(false);
        this.liveActivity.set(null);
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
        this.stats.set(DEFAULT_STATS);
        this.sessionName.set(null);
        this.activeSessionId.set(null);
        this.activeSessionFile.set(null);
        this.activeLeafId.set(null);
        this.activeLeafIsUser.set(false);
        this.branchUserEntries.set([]);
        this.redoStack.set([]);
        this.isMutatingHistory.set(false);
        this.expandedCards.set({});
        this.errorBanner.set(null);
      });

      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return;
      this.requestComposerFocus();
      if (currentPath) {
        void this.refreshProjectSessions(currentPath);
      }
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Switches to an existing persisted session (across the same or a different project). */
  async switchSession(session: SessionEntry): Promise<void> {
    if (session.isDraft) {
      this.requestComposerFocus();
      return;
    }
    const currentWs = this.workspace()?.path;
    if (
      currentWs === session.cwd &&
      this.activeSessionFile() === session.path &&
      (this.connection() === "connected" || this.isSwitchingSession())
    ) {
      this.requestComposerFocus();
      return;
    }

    this.requestComposerFocus();

    // Switching into another project restarts Pi with that project's cwd, then loads the session.
    // Keep sidebar project order stable so the row doesn't jump away under the pointer.
    if (currentWs !== session.cwd || this.connection() !== "connected") {
      await this.openWorkspace(session.cwd, { session, promote: false });
      return;
    }

    const seq = ++this.switchSeq;
    const prevFile = this.activeSessionFile();
    const prevId = this.activeSessionId();
    const prevName = this.sessionName();

    batch(() => {
      this.isSwitchingSession.set(true);
      this.activeSessionFile.set(session.path);
      this.activeSessionId.set(session.id);
      this.sessionName.set(session.name);
      this.liveActivity.set("Loading session…");
      this.errorBanner.set(null);
    });

    try {
      if (this.isStreaming()) {
        await this.rpc("abort").catch(() => {});
      }
      if (seq !== this.switchSeq) return;

      const res = await this.rpc("switch_session", { sessionPath: session.path });
      if (seq !== this.switchSeq) return;
      if (res?.cancelled === true) {
        batch(() => {
          this.activeSessionFile.set(prevFile);
          this.activeSessionId.set(prevId);
          this.sessionName.set(prevName);
        });
        return;
      }

      batch(() => {
        this.activeAssistantId = null;
        this.isStreaming.set(false);
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
        this.activeLeafId.set(null);
        this.activeLeafIsUser.set(false);
        this.branchUserEntries.set([]);
        this.redoStack.set([]);
        this.isMutatingHistory.set(false);
        this.expandedCards.set({});
        this.expandedProjects.update((map) => ({ ...map, [session.cwd]: true }));
      });

      await this.loadTranscriptFromRpc(seq);
      if (seq !== this.switchSeq) return;
      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return;
      this.requestComposerFocus();
      void this.refreshProjectSessions(session.cwd);
    } catch (err) {
      if (seq === this.switchSeq) {
        batch(() => {
          this.activeSessionFile.set(prevFile);
          this.activeSessionId.set(prevId);
          this.sessionName.set(prevName);
          this.errorBanner.set(err instanceof Error ? err.message : String(err));
        });
      }
    } finally {
      if (seq === this.switchSeq) {
        batch(() => {
          this.isSwitchingSession.set(false);
          if (!this.isStreaming()) this.liveActivity.set(null);
        });
      }
    }
  }

  /** Renames either the currently active session (via RPC) or an inactive session file on disk. */
  async renameSession(
    session: { path: string; cwd: string; isDraft?: boolean },
    newName: string,
  ): Promise<boolean> {
    const trimmed = newName.trim();
    const isActive =
      session.isDraft ||
      (this.activeSessionFile() !== null && this.activeSessionFile() === session.path);

    try {
      if (isActive && this.connection() === "connected") {
        await this.rpc("set_session_name", { name: trimmed });
        this.sessionName.set(trimmed || null);
      } else if (!session.isDraft) {
        Sessions.renameSession(session.path, trimmed);
      }
      await this.refreshProjectSessions(session.cwd);
      return true;
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /** Deletes a persisted session `.jsonl` file and resets to a fresh session if it was active. */
  async deleteSession(session: SessionEntry): Promise<boolean> {
    if (session.isDraft) return false;
    const wasActive =
      this.activeSessionFile() !== null && this.activeSessionFile() === session.path;

    try {
      if (wasActive && this.connection() === "connected") {
        await this.newSession();
      }
      Sessions.deleteSession(session.path);
      await this.refreshProjectSessions(session.cwd);
      return true;
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /** Removes a project from the sidebar list without deleting any files or Pi sessions on disk. */
  async removeProjectFromSidebar(projectPath: string): Promise<void> {
    this.addedPaths = this.addedPaths.filter((p) => p !== projectPath);
    Storage.setItem(STORAGE_ADDED_PROJECTS, JSON.stringify(this.addedPaths)).catch(() => {});
    this.syncKnownProjectsRegistry();
    this.projects.update((list) => list.filter((p) => p.path !== projectPath));

    if (this.workspace()?.path === projectPath) {
      if (this.addedPaths.length > 0) {
        await this.openWorkspace(this.addedPaths[0], { promote: false });
      } else {
        this.switchSeq += 1;
        this.rejectAllPending("Project removed");
        try {
          this.client?.stop();
        } catch {
          // Ignore already stopped client
        }
        Storage.removeItem(STORAGE_LAST_WORKSPACE).catch(() => {});
        batch(() => {
          this.workspace.set(null);
          this.connection.set("idle");
          this.errorBanner.set(null);
          this.items.set([]);
          this.models.set([]);
          this.currentModel.set(null);
          this.thinkingLevels.set(["off"]);
          this.thinkingLevel.set("off");
          this.activeAssistantId = null;
          this.isStreaming.set(false);
          this.isCompacting.set(false);
          this.liveActivity.set(null);
          this.steeringQueue.set([]);
          this.followUpQueue.set([]);
          this.stats.set(DEFAULT_STATS);
          this.sessionName.set(null);
          this.activeSessionId.set(null);
          this.activeSessionFile.set(null);
          this.activeLeafId.set(null);
          this.activeLeafIsUser.set(false);
          this.branchUserEntries.set([]);
          this.redoStack.set([]);
          this.isMutatingHistory.set(false);
          this.expandedCards.set({});
          this.piCommands.set([]);
          this.extensionUiQueue.set([]);
          this.activeQuestionnaire = null;
        });
      }
    }
  }

  /** Toggles a project's expanded state in the sidebar and refreshes its sessions on expand. */
  toggleProjectExpanded(projectPath: string): void {
    const nextOpen = !this.expandedProjects()[projectPath];
    this.expandedProjects.update((map) => ({ ...map, [projectPath]: nextOpen }));
    if (nextOpen) {
      void this.refreshProjectSessions(projectPath);
    }
  }

  /** Updates the sidebar search query and lazily loads collapsed projects' sessions on first search. */
  setSidebarFilter(query: string): void {
    this.sidebarFilter.set(query);
    if (query.trim().length > 0 && this.projects().some((p) => !p.sessionsLoaded)) {
      void this.refreshProjects(true);
    }
  }

  /** Loads Pi session metadata strictly for user-added projects on a background thread. */
  async refreshProjects(loadAllSessions = false): Promise<void> {
    if (this.addedPaths.length === 0) {
      this.projects.set([]);
      return;
    }

    this.isLoadingSessions.set(true);
    try {
      const ws = this.workspace();
      const projectPaths = [...this.addedPaths];

      const expandedMap = this.expandedProjects();
      const eager = new Set<string>();
      if (ws) eager.add(ws.path);
      for (const [p, isOpen] of Object.entries(expandedMap)) {
        if (isOpen) eager.add(p);
      }

      const scanned: ProjectGroup[] = await Sessions.scanProjects(
        projectPaths,
        [...eager],
        loadAllSessions,
      );

      const existingByPath = new Map<string, ProjectEntry>();
      for (const p of this.projects()) {
        existingByPath.set(p.path, p);
      }

      const merged: ProjectEntry[] = scanned.map((g) => {
        const prev = existingByPath.get(g.path);
        const keepPrevSessions = !g.sessionsLoaded && prev?.sessionsLoaded;
        return {
          path: g.path,
          name: g.name,
          isGit: g.isGit,
          gitBranch: g.gitBranch ?? null,
          lastActivityMs: g.lastActivityMs,
          sessionCount: g.sessionCount,
          sessionsLoaded: g.sessionsLoaded || Boolean(prev?.sessionsLoaded),
          sessions: keepPrevSessions ? (prev?.sessions ?? []) : g.sessions.map(toSessionEntry),
          pinned: true,
        };
      });

      this.projects.set(merged);
    } catch {
      // Non-fatal scan error; preserve existing list
    } finally {
      this.isLoadingSessions.set(false);
    }
  }

  /** Fast single-project session refresh without rescanning every directory on disk. */
  async refreshProjectSessions(projectPath: string): Promise<void> {
    try {
      const summaries = await Sessions.listForProject(projectPath);
      const mapped = summaries.map(toSessionEntry);
      const lastActivityMs = mapped[0]?.modifiedMs ?? 0;

      this.projects.update((list) => {
        const idx = list.findIndex((p) => p.path === projectPath);
        if (idx < 0) return list;
        const next = [...list];
        next[idx] = {
          ...next[idx],
          sessions: mapped,
          sessionsLoaded: true,
          sessionCount: mapped.length,
          lastActivityMs: Math.max(next[idx].lastActivityMs, lastActivityMs),
        };
        return next;
      });
    } catch {
      // Ignore transient refresh failure
    }
  }

  /**
   * Expands a project in the left sidebar and refreshes its persisted session list
   * WITHOUT altering the user's current foreground view or active session.
   */
  async revealProjectSessionInSidebar(projectPath: string): Promise<void> {
    if (!projectPath) return;
    this.expandedProjects.update((map) => (map[projectPath] ? map : { ...map, [projectPath]: true }));
    await this.refreshProjectSessions(projectPath);
  }

  /**
   * If the user already clicked into a background-dispatched session while it was still
   * running and that dispatch just completed, silently re-sync its transcript from disk.
   */
  async reloadActiveSessionIfMatches(sessionPath: string): Promise<void> {
    if (!sessionPath) return;
    const active = this.activeSessionFile();
    if (!active || active !== sessionPath || this.isStreaming() || this.isSwitchingSession()) {
      return;
    }
    const ws = this.workspace();
    if (!ws || this.connection() !== "connected") return;
    try {
      await this.rpc("switch_session", { sessionPath });
      const seq = this.switchSeq;
      await this.loadTranscriptFromRpc(seq);
      await this.syncSessionState(seq);
    } catch {
      // Non-fatal reload attempt
    }
  }

  private syncKnownProjectsRegistry(): void {
    try {
      Sessions.syncKnownProjects(this.addedPaths);
      Sync.saveProjectsRegistry(this.addedPaths);
    } catch {
      // Non-fatal registry sync failure
    }
  }

  /**
   * Returns the display session list for `project`, synthesizing a live draft row
   * at the top when the currently active Pi session has not been persisted to disk yet.
   */
  sessionsForProject(project: ProjectEntry): SessionEntry[] {
    const ws = this.workspace();
    if (!ws || ws.path !== project.path) {
      return project.sessions;
    }

    // Never synthesize a temporary "New session" draft row while connecting to Pi, loading
    // an existing persisted session, or before this project's persisted sessions are loaded.
    if (this.isSwitchingSession() || this.connection() !== "connected" || !project.sessionsLoaded) {
      return project.sessions;
    }

    const activeFile = this.activeSessionFile();
    const activeId = this.activeSessionId();
    const alreadyPersisted = project.sessions.some(
      (s) => (activeFile && s.path === activeFile) || (activeId && s.id === activeId),
    );
    if (alreadyPersisted) {
      return project.sessions;
    }

    // Show the active live session even before Pi flushes its first turn to disk.
    const transcript = this.items();
    let firstPrompt = "";
    let msgCount = 0;
    for (const item of transcript) {
      if (item.kind === "user") {
        msgCount += 1;
        if (!firstPrompt) firstPrompt = item.text.replace(/\s+/g, " ").trim();
      } else if (item.kind === "assistant") {
        msgCount += 1;
      }
    }

    const draftSession: SessionEntry = {
      id: activeId ?? "active-draft",
      path: activeFile ?? `__draft__:${project.path}`,
      cwd: project.path,
      name: this.sessionName(),
      firstMessage: firstPrompt,
      parentSessionPath: null,
      createdMs: Date.now(),
      modifiedMs: Date.now(),
      messageCount: msgCount,
      isDraft: true,
    };

    return [draftSession, ...project.sessions];
  }

  /** Checks whether a session row corresponds to the active Pi session. */
  isSessionActive(session: SessionEntry): boolean {
    const ws = this.workspace();
    if (!ws || ws.path !== session.cwd) return false;
    if (session.isDraft) return true;
    const activeFile = this.activeSessionFile();
    if (activeFile && session.path === activeFile) return true;
    const activeId = this.activeSessionId();
    if (activeId && session.id === activeId) return true;
    return false;
  }

  /** Returns the currently active session entry if available (for TopBar rename/actions). */
  activeSessionEntry(): SessionEntry | null {
    const ws = this.workspace();
    if (!ws) return null;
    const project = this.projects().find((p) => p.path === ws.path);
    if (!project) return null;
    const list = this.sessionsForProject(project);
    return list.find((s) => this.isSessionActive(s)) ?? list[0] ?? null;
  }

  /** Requests keyboard focus on the composer input (e.g. after switching or starting a session). */
  requestComposerFocus(): void {
    this.composerFocusSeq.update((n) => n + 1);
  }

  /** Registers shell UI navigation callbacks invoked by client slash commands (`/settings`, `/plugins`, `/fork`). */
  setUiHandlers(handlers: {
    openSettings?: () => void;
    openPlugins?: () => void;
    openSkills?: () => void;
    openFiles?: () => void;
    openChanges?: () => void;
    openArtifacts?: () => boolean;
    openBot?: (tab?: "timeline" | "schedules" | "activity" | "memory") => void;
    openMemory?: () => void;
    onMemoryMutated?: () => void;
    onTimerMutated?: () => void;
    onSessionDispatched?: (projectPath?: string | null) => void;
    onArtifactPublished?: (artifactId?: string | null, version?: number | null) => void;
    onWorkspaceMutated?: () => void;
    runDream?: (scopeArg: string) => Promise<{ ok: boolean; summary: string } | null>;
  }): void {
    this.uiHandlers = handlers;
  }

  /** Whether the active session currently has at least one turn that can be undone. */
  canUndo(): boolean {
    return (
      this.connection() === "connected" &&
      !this.isStreaming() &&
      !this.isCompacting() &&
      !this.isMutatingHistory() &&
      this.branchUserEntries().length > 0
    );
  }

  /** Whether an undone turn in the active session can be restored via Redo. */
  canRedo(): boolean {
    return (
      this.connection() === "connected" &&
      !this.isStreaming() &&
      !this.isCompacting() &&
      !this.isMutatingHistory() &&
      this.redoStack().length > 0
    );
  }

  /** Whether the active session has persisted history that can be forked into a new session. */
  canFork(): boolean {
    return (
      this.connection() === "connected" &&
      !this.isStreaming() &&
      !this.isCompacting() &&
      !this.isMutatingHistory() &&
      (this.branchUserEntries().length > 0 || this.activeLeafId() !== null)
    );
  }

  /**
   * Rewinds the current session in-place to right before `entryId` (or the latest user turn
   * when omitted), restoring that user prompt to the composer and pushing a Redo checkpoint.
   */
  async undoToEntry(entryId?: string): Promise<boolean> {
    if (
      this.connection() !== "connected" ||
      this.isStreaming() ||
      this.isCompacting() ||
      this.isMutatingHistory()
    ) {
      return false;
    }

    if (this.branchUserEntries().length === 0) {
      await this.syncBranchEntries();
    }
    const entries = this.branchUserEntries();
    if (entries.length === 0) {
      this.appendNotice("info", "Nothing to undo", "This session has no turns to undo yet.");
      return false;
    }

    const target = entryId
      ? entries.find((e) => e.entryId === entryId) ?? null
      : entries[entries.length - 1];
    if (!target) {
      this.errorBanner.set("Could not find that message in the active branch.");
      return false;
    }

    const seq = ++this.switchSeq;
    const prevLeafId = this.activeLeafId();
    const prevLeafIsUser = this.activeLeafIsUser();

    batch(() => {
      this.isMutatingHistory.set(true);
      this.liveActivity.set("Undoing…");
      this.errorBanner.set(null);
    });

    try {
      await this.rpc("prompt", { message: `/nsp-undo ${target.entryId}` });
      if (seq !== this.switchSeq) return false;

      this.activeAssistantId = null;
      this.activeQuestionnaire = null;
      this.extensionUiQueue.set([]);
      this.expandedCards.set({});

      await this.loadTranscriptFromRpc(seq);
      if (seq !== this.switchSeq) return false;
      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return false;

      batch(() => {
        if (prevLeafId && !prevLeafIsUser && prevLeafId !== this.activeLeafId()) {
          this.redoStack.update((stack) => [
            ...stack,
            { leafId: prevLeafId, restoredText: target.text },
          ]);
        }
        this.draft.set(target.text);
      });

      this.requestComposerFocus();
      const wsPath = this.workspace()?.path;
      if (wsPath) void this.refreshProjectSessions(wsPath);
      return true;
    } catch (err) {
      if (seq === this.switchSeq) {
        this.errorBanner.set(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (seq === this.switchSeq) {
        batch(() => {
          this.isMutatingHistory.set(false);
          if (!this.isStreaming()) this.liveActivity.set(null);
        });
      }
    }
  }

  /** Rewinds the most recent turn in the current session. */
  async undoLastTurn(): Promise<boolean> {
    return this.undoToEntry();
  }

  /** Restores the most recently undone branch tip in the current session. */
  async redoUndo(): Promise<boolean> {
    if (
      this.connection() !== "connected" ||
      this.isStreaming() ||
      this.isCompacting() ||
      this.isMutatingHistory()
    ) {
      return false;
    }

    const stack = this.redoStack();
    if (stack.length === 0) {
      this.appendNotice("info", "Nothing to redo", "There is no undone turn to restore.");
      return false;
    }

    const top = stack[stack.length - 1];
    const seq = ++this.switchSeq;

    batch(() => {
      this.isMutatingHistory.set(true);
      this.liveActivity.set("Restoring…");
      this.errorBanner.set(null);
    });

    try {
      await this.rpc("prompt", { message: `/nsp-redo ${top.leafId}` });
      if (seq !== this.switchSeq) return false;

      this.activeAssistantId = null;
      this.activeQuestionnaire = null;
      this.extensionUiQueue.set([]);
      this.expandedCards.set({});

      await this.loadTranscriptFromRpc(seq);
      if (seq !== this.switchSeq) return false;
      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return false;

      batch(() => {
        this.redoStack.update((cur) => cur.slice(0, -1));
        if (this.draft().trim() === top.restoredText.trim()) {
          this.draft.set("");
        }
      });

      this.requestComposerFocus();
      const wsPath = this.workspace()?.path;
      if (wsPath) void this.refreshProjectSessions(wsPath);
      return true;
    } catch (err) {
      if (seq === this.switchSeq) {
        this.errorBanner.set(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (seq === this.switchSeq) {
        batch(() => {
          this.isMutatingHistory.set(false);
          if (!this.isStreaming()) this.liveActivity.set(null);
        });
      }
    }
  }

  /**
   * Creates a new forked Pi session branched right before `entryId`, switches to it,
   * and optionally restores the selected user prompt to the composer while keeping the original session intact.
   */
  async forkFromEntry(
    entryId: string,
    options?: { restorePrompt?: boolean },
  ): Promise<boolean> {
    const restorePrompt = options?.restorePrompt ?? true;
    if (
      this.connection() !== "connected" ||
      this.isStreaming() ||
      this.isCompacting() ||
      this.isMutatingHistory()
    ) {
      return false;
    }

    const seq = ++this.switchSeq;
    batch(() => {
      this.isMutatingHistory.set(true);
      this.liveActivity.set("Forking session…");
      this.errorBanner.set(null);
    });

    try {
      const res = await this.rpc("fork", { entryId });
      if (seq !== this.switchSeq) return false;
      if (res?.cancelled === true) return false;

      batch(() => {
        this.activeAssistantId = null;
        this.activeQuestionnaire = null;
        this.extensionUiQueue.set([]);
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
        this.expandedCards.set({});
        this.redoStack.set([]);
      });

      await this.loadTranscriptFromRpc(seq);
      if (seq !== this.switchSeq) return false;
      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return false;

      if (restorePrompt && typeof res?.text === "string" && res.text.trim().length > 0) {
        this.draft.set(res.text);
      } else if (!restorePrompt) {
        this.draft.set("");
      }

      this.requestComposerFocus();
      const wsPath = this.workspace()?.path;
      if (wsPath) await this.refreshProjectSessions(wsPath);
      return true;
    } catch (err) {
      if (seq === this.switchSeq) {
        this.errorBanner.set(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (seq === this.switchSeq) {
        batch(() => {
          this.isMutatingHistory.set(false);
          if (!this.isStreaming()) this.liveActivity.set(null);
        });
      }
    }
  }

  /**
   * Forks into a new linked session right after a specific assistant turn.
   * When a subsequent user turn exists (`nextUserEntryId`), branches before that next user turn
   * without restoring its prompt; otherwise clones at the current session tip.
   */
  async forkAfterAssistant(nextUserEntryId: string | null): Promise<boolean> {
    if (nextUserEntryId) {
      return this.forkFromEntry(nextUserEntryId, { restorePrompt: false });
    }
    return this.forkAtCurrentTip();
  }

  /**
   * Forks (clones) the current session — or a target sidebar session — at its current tip
   * into a brand-new linked session file and switches to it.
   */
  async forkAtCurrentTip(targetSession?: SessionEntry): Promise<boolean> {
    if (targetSession && !this.isSessionActive(targetSession)) {
      await this.switchSession(targetSession);
    }
    if (
      this.connection() !== "connected" ||
      this.isStreaming() ||
      this.isCompacting() ||
      this.isMutatingHistory()
    ) {
      return false;
    }

    if (!this.activeLeafId() && this.branchUserEntries().length === 0) {
      await this.syncBranchEntries();
    }
    if (!this.activeLeafId() && this.branchUserEntries().length === 0) {
      this.appendNotice(
        "info",
        "Cannot fork empty session",
        "Send at least one message before forking this session.",
      );
      return false;
    }

    const seq = ++this.switchSeq;
    batch(() => {
      this.isMutatingHistory.set(true);
      this.liveActivity.set("Forking session…");
      this.errorBanner.set(null);
    });

    try {
      const res = await this.rpc("clone");
      if (seq !== this.switchSeq) return false;
      if (res?.cancelled === true) return false;

      batch(() => {
        this.activeAssistantId = null;
        this.activeQuestionnaire = null;
        this.extensionUiQueue.set([]);
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
        this.expandedCards.set({});
        this.redoStack.set([]);
      });

      await this.loadTranscriptFromRpc(seq);
      if (seq !== this.switchSeq) return false;
      await this.syncSessionState(seq);
      if (seq !== this.switchSeq) return false;

      this.requestComposerFocus();
      const wsPath = this.workspace()?.path;
      if (wsPath) await this.refreshProjectSessions(wsPath);
      return true;
    } catch (err) {
      if (seq === this.switchSeq) {
        this.errorBanner.set(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      if (seq === this.switchSeq) {
        batch(() => {
          this.isMutatingHistory.set(false);
          if (!this.isStreaming()) this.liveActivity.set(null);
        });
      }
    }
  }

  /**
   * Returns all available composer slash commands:
   * Pi dynamic commands (`extension`, `prompt`, `skill` — excluding `/mcp` which lives in Settings),
   * built-in workflow templates (`/goal`, `/plan`, `/review` when not overridden by Pi),
   * and NSP client commands (`/new`, `/compact`, `/name`, `/thinking`, `/reload`, `/plugins`, `/settings`).
   */
  allSlashCommands(): SlashCommandItem[] {
    const dynamic = this.piCommands();
    const seen = new Set<string>(dynamic.map((c) => c.name.toLowerCase()));
    const merged: SlashCommandItem[] = [];

    // Built-in workflow commands first unless overridden by a user/project Pi command.
    for (const cmd of builtinWorkflowCommands()) {
      if (!seen.has(cmd.name.toLowerCase())) {
        merged.push(cmd);
        seen.add(cmd.name.toLowerCase());
      }
    }

    // Dynamic Pi commands (extensions, prompt templates, skills).
    for (const cmd of dynamic) {
      merged.push(cmd);
    }

    // Native client session commands.
    for (const cmd of builtinClientCommands()) {
      if (!seen.has(cmd.name.toLowerCase())) {
        merged.push(cmd);
        seen.add(cmd.name.toLowerCase());
      }
    }

    return merged;
  }

  /** Responds to the active blocking Pi `extension_ui_request` dialog. */
  respondExtensionUi(
    response:
      | { id: string; value: string }
      | { id: string; confirmed: boolean }
      | { id: string; cancelled: true },
  ): void {
    this.extensionUiQueue.update((q) => q.filter((req) => req.id !== response.id));
    if (this.extensionUiQueue().length === 0 && this.isStreaming()) {
      this.liveActivity.set("Continuing…");
    }
    try {
      this.client?.sendRaw(
        JSON.stringify({
          type: "extension_ui_response",
          ...response,
        }),
      );
    } catch {
      // Ignore send failure if process already exited
    }
  }

  addPendingImages(images: ImageAttachment[]): void {
    if (images.length === 0) return;
    this.pendingImages.update((prev) => {
      const next = [...prev];
      for (const img of images) {
        if (next.length >= MAX_IMAGE_ATTACHMENTS) break;
        if (!next.some((x) => x.id === img.id)) next.push(img);
      }
      return next;
    });
  }

  removePendingImage(id: string): void {
    this.pendingImages.update((prev) => prev.filter((img) => img.id !== id));
  }

  clearPendingImages(): void {
    this.pendingImages.set([]);
  }

  /** Sends a prompt when idle, steers/queues when streaming, or dispatches slash commands. */
  async submitDraft(mode: "auto" | "steer" | "followUp" = "auto"): Promise<void> {
    const text = this.draft().trim();
    const images = this.pendingImages();
    if (!text && images.length === 0) return;

    // Handle leading `/command` invocations first (only when no image attachments).
    if (images.length === 0 && text.startsWith("/") && !text.includes("\n")) {
      const handled = await this.tryDispatchSlashCommand(text, mode);
      if (handled) return;
    }

    if (this.connection() !== "connected") {
      this.errorBanner.set("Pi is not connected. Reconnect before sending a message.");
      return;
    }

    this.errorBanner.set(null);
    this.redoStack.set([]);
    const streaming = this.isStreaming();
    const rpcImages = images.length > 0 ? toPiRpcImages(images) : undefined;
    const wireMessage = text || "Please inspect the attached image(s).";

    if (!streaming) {
      batch(() => {
        this.draft.set("");
        this.pendingImages.set([]);
      });
      this.appendOptimisticUser(text, images);
      try {
        const res = await this.rpc("prompt", {
          message: wireMessage,
          ...(rpcImages ? { images: rpcImages } : {}),
        });
        if (res?.disposition === "handled") {
          this.liveActivity.set(null);
        }
      } catch (err) {
        this.errorBanner.set(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const behavior = mode === "followUp" ? "followUp" : "steer";
    batch(() => {
      this.draft.set("");
      this.pendingImages.set([]);
    });
    try {
      if (behavior === "followUp") {
        await this.rpc("follow_up", {
          message: wireMessage,
          ...(rpcImages ? { images: rpcImages } : {}),
        });
      } else {
        await this.rpc("steer", {
          message: wireMessage,
          ...(rpcImages ? { images: rpcImages } : {}),
        });
      }
    } catch (err) {
      // Restore draft and attachments if queuing failed so user never loses input.
      batch(() => {
        this.draft.set(text);
        this.pendingImages.set(images);
      });
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  private async tryDispatchSlashCommand(
    text: string,
    mode: "auto" | "steer" | "followUp",
  ): Promise<boolean> {
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return false;
    const rawName = match[1];
    const lower = rawName.toLowerCase();
    const args = (match[2] ?? "").trim();

    // 1. Client-side UI commands that work even when disconnected.
    if (lower === "settings") {
      this.draft.set("");
      this.uiHandlers.openSettings?.();
      return true;
    }
    if (lower === "plugins") {
      this.draft.set("");
      this.uiHandlers.openPlugins?.();
      return true;
    }
    if (lower === "skills") {
      this.draft.set("");
      this.uiHandlers.openSkills?.();
      return true;
    }
    if (lower === "files") {
      this.draft.set("");
      this.uiHandlers.openFiles?.();
      return true;
    }
    if (lower === "changes") {
      this.draft.set("");
      this.uiHandlers.openChanges?.();
      return true;
    }
    if (lower === "artifacts") {
      this.draft.set("");
      const opened = this.uiHandlers.openArtifacts?.() ?? false;
      if (!opened) {
        this.appendNotice("info", "Artifacts", "No artifacts have been created in this session yet.");
      }
      return true;
    }
    if (lower === "bot") {
      this.draft.set("");
      const sub = args.toLowerCase();
      const tab =
        sub === "schedules" || sub === "timers"
          ? "schedules"
          : sub === "activity"
            ? "activity"
            : sub === "memory"
              ? "memory"
              : "timeline";
      this.uiHandlers.openBot?.(tab);
      return true;
    }
    if (lower === "memory") {
      this.draft.set("");
      this.uiHandlers.openMemory?.();
      return true;
    }
    if (lower === "dream") {
      this.draft.set("");
      if (!this.uiHandlers.runDream) return true;
      const scopeHint = args.toLowerCase();
      const targetLabel =
        scopeHint === "global" || !this.workspace()
          ? "Global"
          : this.workspace()?.name || "Project";
      this.appendNotice(
        "info",
        `Dreaming (${targetLabel})`,
        "Consolidating recent transcripts, resolving contradictions, and tightening MEMORY.md…",
      );
      void this.uiHandlers.runDream(scopeHint).then((res) => {
        if (!res) return;
        this.appendNotice(
          res.ok ? "info" : "danger",
          res.ok ? `Dream complete (${targetLabel})` : `Dream failed (${targetLabel})`,
          res.summary,
        );
      });
      return true;
    }

    if (this.connection() !== "connected") {
      this.errorBanner.set("Pi is not connected. Reconnect before running slash commands.");
      return true;
    }

    this.errorBanner.set(null);

    // 2. Check whether Pi itself registered this command (extension, prompt template, or skill).
    const piCmd = this.piCommands().find((c) => c.name === rawName || c.name.toLowerCase() === lower);
    if (piCmd) {
      this.draft.set("");
      if (piCmd.source === "extension") {
        // Extension commands run immediately via `prompt` even while streaming.
        try {
          const res = await this.rpc("prompt", { message: text });
          if (res?.disposition === "handled") {
            this.liveActivity.set(null);
          }
        } catch (err) {
          this.errorBanner.set(err instanceof Error ? err.message : String(err));
        }
        return true;
      }

      // Prompt templates and skills are expanded server-side by Pi; let Pi's message_start render the turn.
      try {
        if (!this.isStreaming()) {
          const res = await this.rpc("prompt", { message: text });
          if (res?.disposition === "handled") {
            this.liveActivity.set(null);
          }
        } else if (mode === "followUp") {
          await this.rpc("follow_up", { message: text });
        } else {
          await this.rpc("steer", { message: text });
        }
      } catch (err) {
        this.draft.set(text);
        this.errorBanner.set(err instanceof Error ? err.message : String(err));
      }
      return true;
    }

    // 3. Built-in NSP client session commands.
    switch (lower) {
      case "new":
        this.draft.set("");
        await this.newSession();
        return true;

      case "fork": {
        this.draft.set("");
        await this.forkAtCurrentTip();
        return true;
      }

      case "undo":
        this.draft.set("");
        await this.undoLastTurn();
        return true;

      case "redo":
        this.draft.set("");
        await this.redoUndo();
        return true;

      case "compact":
        this.draft.set("");
        await this.compactContext();
        return true;

      case "reload": {
        this.draft.set("");
        const ws = this.workspace();
        if (ws) {
          await this.openWorkspace(ws.path, {
            sessionPath: this.activeSessionFile() ?? undefined,
            promote: false,
          });
        }
        return true;
      }

      case "name": {
        if (!args) {
          this.draft.set("/name ");
          this.appendNotice("info", "Rename session", "Usage: /name <new session title>");
          return true;
        }
        this.draft.set("");
        const active = this.activeSessionEntry();
        if (active) {
          await this.renameSession(active, args);
        } else {
          await this.rpc("set_session_name", { name: args }).catch((err) => {
            this.errorBanner.set(err instanceof Error ? err.message : String(err));
          });
          this.sessionName.set(args);
        }
        return true;
      }

      case "thinking": {
        const levels = this.thinkingLevels();
        const chosen = levels.find((l) => l.toLowerCase() === args.toLowerCase());
        if (!chosen) {
          this.draft.set("/thinking ");
          this.appendNotice(
            "info",
            "Thinking level",
            `Available levels: ${levels.join(", ")}. Example: /thinking high`,
          );
          return true;
        }
        this.draft.set("");
        await this.selectThinkingLevel(chosen);
        this.appendNotice("info", "Thinking level updated", `Reasoning effort set to ${chosen}.`);
        return true;
      }

      case "goal":
      case "plan":
      case "review": {
        if ((lower === "goal" || lower === "plan") && !args) {
          this.draft.set(`/${lower} `);
          this.appendNotice(
            "info",
            `/${lower} requires a description`,
            lower === "goal"
              ? "Usage: /goal <objective to achieve and verify end-to-end>"
              : "Usage: /plan <task to plan before editing>",
          );
          return true;
        }
        const expanded = expandWorkflowPrompt(lower, args);
        this.draft.set("");
        this.redoStack.set([]);
        if (!this.isStreaming()) {
          this.lastOptimisticUserText = expanded;
          this.activeAssistantId = null;
          this.appendUserMessage(text);
          try {
            const res = await this.rpc("prompt", { message: expanded });
            if (res?.disposition === "handled") {
              this.liveActivity.set(null);
            }
          } catch (err) {
            this.errorBanner.set(err instanceof Error ? err.message : String(err));
          }
        } else if (mode === "followUp") {
          await this.rpc("follow_up", { message: expanded }).catch((err) => {
            this.draft.set(text);
            this.errorBanner.set(err instanceof Error ? err.message : String(err));
          });
        } else {
          await this.rpc("steer", { message: expanded }).catch((err) => {
            this.draft.set(text);
            this.errorBanner.set(err instanceof Error ? err.message : String(err));
          });
        }
        return true;
      }
    }

    return false;
  }

  /** Sends a starter prompt immediately from the empty state. */
  async sendQuickPrompt(text: string): Promise<void> {
    this.draft.set(text);
    await this.submitDraft("auto");
  }

  /**
   * Sends an explicit prompt from a synced mobile/remote client without overwriting
   * whatever draft text the user may currently be composing on Desktop.
   */
  async submitRemotePrompt(
    rawText: string,
    mode: "auto" | "steer" | "followUp" = "auto",
  ): Promise<void> {
    const text = rawText.trim();
    if (!text) return;
    if (this.connection() !== "connected") {
      throw new Error("Pi is not connected on the host desktop.");
    }

    this.errorBanner.set(null);
    this.redoStack.set([]);

    if (!this.isStreaming()) {
      this.appendOptimisticUser(text);
      const res = await this.rpc("prompt", { message: text });
      if (res?.disposition === "handled") {
        this.liveActivity.set(null);
      }
      return;
    }

    const behavior = mode === "followUp" ? "followUp" : "steer";
    if (behavior === "followUp") {
      await this.rpc("follow_up", { message: text });
      this.followUpQueue.update((q) => [...q, text]);
    } else {
      await this.rpc("steer", { message: text });
      this.steeringQueue.update((q) => [...q, text]);
    }
  }

  /**
   * Implements Pi's canonical interactive Esc behavior:
   * clears queued steering/follow-up messages first, restores them to the composer, then aborts.
   */
  async abortRun(): Promise<void> {
    if (this.connection() !== "connected") return;
    // Cancel any open blocking extension UI prompt first so Pi unblocks before aborting.
    const pendingUi = this.extensionUiQueue();
    if (pendingUi.length > 0) {
      this.extensionUiQueue.set([]);
      this.activeQuestionnaire = null;
      for (const req of pendingUi) {
        try {
          this.client?.sendRaw(
            JSON.stringify({
              type: "extension_ui_response",
              id: req.id,
              cancelled: true,
            }),
          );
        } catch {
          // Ignore send failure
        }
      }
    }
    try {
      const cleared = await this.rpc("clear_queue");
      const steering = Array.isArray(cleared?.steering) ? (cleared.steering as string[]) : [];
      const followUp = Array.isArray(cleared?.followUp) ? (cleared.followUp as string[]) : [];
      const restored = [...steering, ...followUp].filter((s) => typeof s === "string" && s.trim().length > 0);
      if (restored.length > 0) {
        const existing = this.draft().trim();
        const combined = existing ? `${existing}\n${restored.join("\n")}` : restored.join("\n");
        this.draft.set(combined);
      }
      await this.rpc("abort");
      batch(() => {
        this.isStreaming.set(false);
        this.liveActivity.set(null);
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
      });
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Clears queued steering/follow-up messages and restores them into the draft input. */
  async clearQueue(): Promise<void> {
    if (this.connection() !== "connected") return;
    try {
      const cleared = await this.rpc("clear_queue");
      const steering = Array.isArray(cleared?.steering) ? (cleared.steering as string[]) : [];
      const followUp = Array.isArray(cleared?.followUp) ? (cleared.followUp as string[]) : [];
      const restored = [...steering, ...followUp].filter((s) => typeof s === "string" && s.trim().length > 0);
      animateLayout();
      batch(() => {
        this.steeringQueue.set([]);
        this.followUpQueue.set([]);
        if (restored.length > 0 && !this.draft().trim()) {
          this.draft.set(restored.join("\n"));
        }
      });
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Switches the active Pi provider/model. */
  async selectModelByKey(key: string | null): Promise<void> {
    if (!key || this.connection() !== "connected") return;
    const parsed = parseModelKey(key);
    if (!parsed) return;
    try {
      const data = await this.rpc("set_model", {
        provider: parsed.provider,
        modelId: parsed.modelId,
      });
      if (data && typeof data.id === "string" && typeof data.provider === "string") {
        this.currentModel.set(data as unknown as PiModel);
      }
      await this.refreshThinkingLevels();
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Updates the reasoning/thinking level. */
  async selectThinkingLevel(level: string | null): Promise<void> {
    if (!level || this.connection() !== "connected") return;
    try {
      await this.rpc("set_thinking_level", { level });
      this.thinkingLevel.set(level as ThinkingLevel);
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Manually compacts conversation context. */
  async compactContext(): Promise<void> {
    if (this.connection() !== "connected" || this.isCompacting()) return;
    this.isCompacting.set(true);
    this.liveActivity.set("Compacting context…");
    try {
      const data = await this.rpc("compact");
      const before = typeof data?.tokensBefore === "number" ? data.tokensBefore : null;
      const after = typeof data?.estimatedTokensAfter === "number" ? data.estimatedTokensAfter : null;
      const detail =
        before !== null && after !== null
          ? `Reduced context from ${before.toLocaleString()} to ~${after.toLocaleString()} tokens.`
          : "Conversation context summarized.";
      this.appendNotice("info", "Context compacted", detail);
      await this.refreshStats();
    } catch (err) {
      this.errorBanner.set(err instanceof Error ? err.message : String(err));
    } finally {
      this.isCompacting.set(false);
      if (!this.isStreaming()) this.liveActivity.set(null);
    }
  }

  /** Toggles sidebar visibility with a native layout glide. */
  toggleSidebar(): void {
    animateLayout();
    this.sidebarOpen.update((open) => !open);
  }

  /** Sets app color scheme and persists preference. */
  setAppearance(mode: AppearanceMode): void {
    this.appearance.set(mode);
    setColorScheme(mode);
    Storage.setItem(STORAGE_APPEARANCE, mode).catch(() => {});
  }

  /** Toggles an expandable thinking, intermediate-steps, or tool card by stable key. */
  toggleCardExpanded(key: string, currentOpen?: boolean): void {
    this.expandedCards.update((map) => ({
      ...map,
      [key]: currentOpen !== undefined ? !currentOpen : !map[key],
    }));
  }

  /** Marks an item as recently copied for brief icon feedback. */
  markCopied(id: string): void {
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copiedId.set(id);
    this.copyTimer = setTimeout(() => {
      this.copiedId.set(null);
      this.copyTimer = null;
    }, 1500);
  }

  /** Returns the text of the latest settled assistant reply for quick copy. */
  lastAssistantText(): string | null {
    const list = this.items();
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      if (entry.kind === "assistant" && entry.text.trim().length > 0) {
        return entry.text;
      }
    }
    return null;
  }

  /** Gracefully stops Pi on application quit. */
  dispose(): void {
    this.rejectAllPending("Application exiting");
    this.stopRecord?.();
    this.stopStatus?.();
    this.stopRecord = null;
    this.stopStatus = null;
    if (this.client) {
      try {
        this.client.stop();
        this.client.dispose();
      } catch {
        // Ignore already-disposed client on shutdown
      }
      this.client = null;
    }
  }

  /** Current selected model key formatted for the Select component. */
  currentModelKey(): string | null {
    const m = this.currentModel();
    return m ? modelKey(m.provider, m.id) : null;
  }

  private ensureClient(): PiClient {
    if (!this.client) {
      const client = new PiClient();
      this.stopRecord = client.onRecord((json) => this.handleRecordLine(json));
      this.stopStatus = client.onStatus((status) => this.handleProcessStatus(status));
      this.client = client;
    }
    return this.client;
  }

  private rpc(
    command: string,
    payload?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown> | undefined> {
    const client = this.client;
    if (!client || !client.running) {
      return Promise.reject(new Error("Pi process is not running."));
    }
    const id = `req-${++this.reqCounter}`;
    const payloadJson = payload ? JSON.stringify(payload) : null;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command '${command}' timed out.`));
      }, timeoutMs);

      this.pending.set(id, { command, resolve, reject, timer });
      try {
        client.sendCommand(id, command, payloadJson);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(reason: string): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private async loadTranscriptFromRpc(expectedSeq: number): Promise<void> {
    const data = await this.rpc("get_messages");
    if (expectedSeq !== this.switchSeq) return;
    const rawMessages = Array.isArray(data?.messages) ? data.messages : [];
    const hydrated = hydrateMessagesToTranscript(rawMessages, `s${expectedSeq}`);
    this.items.set(hydrated);
  }

  private async syncSessionState(expectedSeq?: number): Promise<void> {
    try {
      const [stateRes, modelsRes, levelsRes, commandsRes] = await Promise.allSettled([
        this.rpc("get_state"),
        this.rpc("get_available_models"),
        this.rpc("get_available_thinking_levels"),
        this.rpc("get_commands"),
      ]);
      if (expectedSeq !== undefined && expectedSeq !== this.switchSeq) return;

      batch(() => {
        if (stateRes.status === "fulfilled" && stateRes.value) {
          const st = stateRes.value;
          if (st.model && typeof st.model === "object") {
            this.currentModel.set(st.model as PiModel);
          }
          if (typeof st.thinkingLevel === "string") {
            this.thinkingLevel.set(st.thinkingLevel as ThinkingLevel);
          }
          if (typeof st.isStreaming === "boolean") {
            this.isStreaming.set(st.isStreaming);
          }
          this.sessionName.set(typeof st.sessionName === "string" && st.sessionName.trim() ? st.sessionName.trim() : null);
          this.activeSessionId.set(typeof st.sessionId === "string" ? st.sessionId : null);
          this.activeSessionFile.set(typeof st.sessionFile === "string" ? st.sessionFile : null);
        }

        if (modelsRes.status === "fulfilled" && modelsRes.value) {
          const list = modelsRes.value.models;
          if (Array.isArray(list)) {
            this.models.set(list as PiModel[]);
          }
        }

        if (levelsRes.status === "fulfilled" && levelsRes.value) {
          const levels = levelsRes.value.levels;
          if (Array.isArray(levels) && levels.length > 0) {
            this.thinkingLevels.set(levels as ThinkingLevel[]);
          }
        }

        if (commandsRes.status === "fulfilled" && commandsRes.value) {
          const rawCommands = commandsRes.value.commands;
          if (Array.isArray(rawCommands)) {
            const parsed: SlashCommandItem[] = [];
            for (const entry of rawCommands) {
              if (!entry || typeof entry !== "object") continue;
              const rec = entry as Record<string, unknown>;
              const name = typeof rec.name === "string" ? rec.name.trim() : "";
              // Keep MCP management in Settings and hide internal NSP bridge commands.
              if (
                !name ||
                name.toLowerCase() === "mcp" ||
                name.toLowerCase().startsWith("nsp-")
              ) {
                continue;
              }
              const rawSource = typeof rec.source === "string" ? rec.source : "extension";
              const source: SlashCommandSource =
                rawSource === "prompt" || rawSource === "skill" ? rawSource : "extension";
              const desc =
                typeof rec.description === "string" && rec.description.trim()
                  ? rec.description.trim()
                  : source === "skill"
                    ? "Run Pi skill"
                    : source === "prompt"
                      ? "Expand Pi prompt template"
                      : "Run Pi extension command";
              const sourceInfo = rec.sourceInfo as Record<string, unknown> | undefined;
              const scope =
                sourceInfo && typeof sourceInfo.scope === "string" ? sourceInfo.scope : undefined;
              parsed.push({
                name,
                description: desc,
                source,
                takesArgs: source === "prompt" || source === "skill",
                scope,
              });
            }
            this.piCommands.set(parsed);
          }
        }
      });

      if (expectedSeq !== undefined && expectedSeq !== this.switchSeq) return;
      await Promise.all([
        this.refreshStats(expectedSeq),
        this.syncBranchEntries(expectedSeq),
      ]);
    } catch {
      // Non-fatal startup sync error; individual commands report errors if needed
    }
  }

  /**
   * Reads Pi's append-only entry tree (`get_entries`) to track the active leaf,
   * extract active-branch user turns for Undo/Fork, and annotate rendered user bubbles.
   */
  async syncBranchEntries(expectedSeq?: number): Promise<void> {
    try {
      const data = await this.rpc("get_entries");
      if (!data) return;
      if (expectedSeq !== undefined && expectedSeq !== this.switchSeq) return;

      const entries = Array.isArray(data.entries) ? data.entries : [];
      const leafId = typeof data.leafId === "string" && data.leafId ? data.leafId : null;
      const { all, postCompaction, leafIsUser } = extractActiveBranchUserEntries(entries, leafId);

      batch(() => {
        this.activeLeafId.set(leafId);
        this.activeLeafIsUser.set(leafIsUser);
        this.branchUserEntries.set(all);
        this.annotateUserEntryIds(postCompaction);
      });
    } catch {
      // Fall back to get_fork_messages on older Pi builds without get_entries.
      try {
        const forkRes = await this.rpc("get_fork_messages");
        if (!forkRes || (expectedSeq !== undefined && expectedSeq !== this.switchSeq)) return;
        const raw = Array.isArray(forkRes.messages) ? forkRes.messages : [];
        const fallback: BranchUserEntry[] = [];
        for (const m of raw) {
          if (!m || typeof m !== "object") continue;
          const rec = m as Record<string, unknown>;
          const eid = typeof rec.entryId === "string" ? rec.entryId : "";
          const txt = typeof rec.text === "string" ? rec.text : "";
          if (eid && txt) {
            fallback.push({ entryId: eid, parentId: null, text: txt, timestamp: Date.now() });
          }
        }
        batch(() => {
          this.branchUserEntries.set(fallback);
          this.annotateUserEntryIds(fallback);
        });
      } catch {
        // Ignore transient sync failures
      }
    }
  }

  private annotateUserEntryIds(branchUsers: BranchUserEntry[]): void {
    if (branchUsers.length === 0) return;
    const current = this.items();
    const userIndices: number[] = [];
    for (let i = 0; i < current.length; i++) {
      if (current[i].kind === "user") userIndices.push(i);
    }
    if (userIndices.length === 0) return;

    const count = Math.min(userIndices.length, branchUsers.length);
    let changed = false;
    const next = [...current];
    for (let k = 0; k < count; k++) {
      const itemIdx = userIndices[userIndices.length - 1 - k];
      const entry = branchUsers[branchUsers.length - 1 - k];
      const existing = next[itemIdx];
      if (existing.kind === "user" && existing.entryId !== entry.entryId) {
        next[itemIdx] = { ...existing, entryId: entry.entryId };
        changed = true;
      }
    }
    if (changed) {
      this.items.set(next);
    }
  }

  private async refreshThinkingLevels(): Promise<void> {
    try {
      const [levelsRes, stateRes] = await Promise.all([
        this.rpc("get_available_thinking_levels"),
        this.rpc("get_state"),
      ]);
      batch(() => {
        if (levelsRes && Array.isArray(levelsRes.levels) && levelsRes.levels.length > 0) {
          this.thinkingLevels.set(levelsRes.levels as ThinkingLevel[]);
        }
        if (stateRes && typeof stateRes.thinkingLevel === "string") {
          this.thinkingLevel.set(stateRes.thinkingLevel as ThinkingLevel);
        }
      });
    } catch {
      // Ignore transient refresh errors
    }
  }

  private async refreshStats(expectedSeq?: number): Promise<void> {
    try {
      const data = await this.rpc("get_session_stats");
      if (!data) return;
      if (expectedSeq !== undefined && expectedSeq !== this.switchSeq) return;
      const tokens = (data.tokens as SessionStats["tokens"] | undefined) ?? DEFAULT_STATS.tokens;
      const sessionId = typeof data.sessionId === "string" ? data.sessionId : undefined;
      const sessionFile = typeof data.sessionFile === "string" ? data.sessionFile : undefined;
      batch(() => {
        if (sessionId) this.activeSessionId.set(sessionId);
        if (sessionFile) this.activeSessionFile.set(sessionFile);
        this.stats.set({
          sessionId,
          sessionFile,
          userMessages: typeof data.userMessages === "number" ? data.userMessages : 0,
          assistantMessages: typeof data.assistantMessages === "number" ? data.assistantMessages : 0,
          toolCalls: typeof data.toolCalls === "number" ? data.toolCalls : 0,
          tokens,
          cost: typeof data.cost === "number" ? data.cost : 0,
          contextUsage: data.contextUsage as SessionStats["contextUsage"],
        });
      });
    } catch {
      // Ignore stats refresh failure
    }
  }

  private recordPinnedProject(entry: WorkspaceEntry, promote = true): void {
    if (!this.addedPaths.includes(entry.path)) {
      this.addedPaths = promote
        ? [entry.path, ...this.addedPaths]
        : [...this.addedPaths, entry.path];
    }
    Storage.setItem(STORAGE_ADDED_PROJECTS, JSON.stringify(this.addedPaths)).catch(() => {});
    Storage.setItem(STORAGE_LAST_WORKSPACE, entry.path).catch(() => {});
    this.syncKnownProjectsRegistry();
  }

  private handleProcessStatus(status: PiProcessStatus): void {
    if (status.kind === "exited") {
      this.rejectAllPending(status.message || "Pi process exited");
      batch(() => {
        this.connection.set("error");
        this.isStreaming.set(false);
        this.liveActivity.set(null);
        this.errorBanner.set(status.message || "Pi process exited unexpectedly.");
      });
    } else if (status.kind === "error") {
      batch(() => {
        this.connection.set("error");
        this.isStreaming.set(false);
        this.liveActivity.set(null);
        this.errorBanner.set(status.message);
      });
    }
  }

  private handleRecordLine(rawJson: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = record.type;
    if (type === "response") {
      this.handleRpcResponse(record as unknown as RpcResponseRecord);
      return;
    }

    if (type === "extension_ui_request") {
      this.handleExtensionUiRequest(record);
      return;
    }

    if (typeof type !== "string") return;
    this.handleSessionEvent(type, record);
  }

  private handleExtensionUiRequest(rec: Record<string, unknown>): void {
    const id = typeof rec.id === "string" ? rec.id : "";
    const method = typeof rec.method === "string" ? rec.method : "";
    if (!method) return;

    switch (method) {
      case "notify": {
        const msg = typeof rec.message === "string" ? rec.message : "";
        if (!msg) return;
        const notifyType = typeof rec.notifyType === "string" ? rec.notifyType : "info";
        const tone =
          notifyType === "error" ? "danger" : notifyType === "warning" ? "warning" : "info";
        this.appendNotice(tone, "Pi extension", msg);
        return;
      }

      case "set_editor_text":
        if (typeof rec.text === "string") {
          this.draft.set(rec.text);
        }
        return;

      case "select": {
        if (!id) return;
        const options = Array.isArray(rec.options)
          ? rec.options.filter((o): o is string => typeof o === "string")
          : [];
        const title = typeof rec.title === "string" ? rec.title : "Choose an option";
        const timeout = typeof rec.timeout === "number" ? rec.timeout : undefined;
        const questionnaireContext = this.matchQuestionnaireContext(title);
        batch(() => {
          this.extensionUiQueue.update((q) => [
            ...q,
            { id, method: "select", title, options, timeout, questionnaireContext },
          ]);
          this.liveActivity.set("Waiting for your answer…");
        });
        return;
      }

      case "confirm": {
        if (!id) return;
        const title = typeof rec.title === "string" ? rec.title : "Confirm action";
        const message = typeof rec.message === "string" ? rec.message : "";
        const timeout = typeof rec.timeout === "number" ? rec.timeout : undefined;
        batch(() => {
          this.extensionUiQueue.update((q) => [
            ...q,
            { id, method: "confirm", title, message, timeout },
          ]);
          this.liveActivity.set("Waiting for confirmation…");
        });
        return;
      }

      case "input": {
        if (!id) return;
        const title = typeof rec.title === "string" ? rec.title : "Input required";
        const placeholder = typeof rec.placeholder === "string" ? rec.placeholder : undefined;
        const timeout = typeof rec.timeout === "number" ? rec.timeout : undefined;
        const questionnaireContext = this.matchQuestionnaireContext(title);
        batch(() => {
          this.extensionUiQueue.update((q) => [
            ...q,
            { id, method: "input", title, placeholder, timeout, questionnaireContext },
          ]);
          this.liveActivity.set("Waiting for your answer…");
        });
        return;
      }

      case "editor": {
        if (!id) return;
        const title = typeof rec.title === "string" ? rec.title : "Edit text";
        const prefill = typeof rec.prefill === "string" ? rec.prefill : undefined;
        const timeout = typeof rec.timeout === "number" ? rec.timeout : undefined;
        batch(() => {
          this.extensionUiQueue.update((q) => [
            ...q,
            { id, method: "editor", title, prefill, timeout },
          ]);
          this.liveActivity.set("Waiting for your input…");
        });
        return;
      }
    }
  }

  private matchQuestionnaireContext(title: string): QuestionnaireContext | undefined {
    const active = this.activeQuestionnaire;
    if (!active || active.questions.length === 0) return undefined;
    const idx = active.questions.findIndex((q) => title.includes(q.question));
    if (idx < 0) return undefined;
    return {
      questionIndex: idx,
      totalQuestions: active.questions.length,
      question: active.questions[idx],
    };
  }

  private handleRpcResponse(res: RpcResponseRecord): void {
    if (res.id) {
      const pending = this.pending.get(res.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(res.id);
        if (res.success) {
          pending.resolve(res.data);
        } else {
          pending.reject(new Error(res.error || `Command '${res.command}' failed.`));
        }
        return;
      }
    }
    if (!res.success && res.error) {
      this.errorBanner.set(res.error);
    }
  }

  private handleSessionEvent(type: string, ev: Record<string, unknown>): void {
    switch (type) {
      case "agent_start":
        batch(() => {
          this.isStreaming.set(true);
          this.liveActivity.set("Thinking…");
          this.errorBanner.set(null);
        });
        break;

      case "turn_start":
        this.ensureActiveAssistant();
        break;

      case "message_start": {
        const msg = ev.message as Record<string, unknown> | undefined;
        if (!msg) break;
        if (msg.role === "user") {
          const text = extractTextContent(msg.content).trim();
          const imgs = extractImageAttachments(msg.content, `live-${this.itemCounter + 1}`);
          const matchesOptimistic =
            this.lastOptimisticUserText !== null &&
            (text === this.lastOptimisticUserText ||
              (this.lastOptimisticUserText === "" &&
                text === "Please inspect the attached image(s)." &&
                imgs.length > 0));
          if (matchesOptimistic) {
            this.lastOptimisticUserText = null;
          } else if (text || imgs.length > 0) {
            this.appendUserMessage(text, imgs);
          }
        } else if (msg.role === "assistant") {
          this.ensureActiveAssistant();
        }
        break;
      }

      case "message_update": {
        const sub = ev.assistantMessageEvent as Record<string, unknown> | undefined;
        if (!sub || typeof sub.type !== "string") break;
        const assistantId = this.ensureActiveAssistant();
        this.applyAssistantDelta(assistantId, sub, ev.usage);
        break;
      }

      case "message_end": {
        const msg = ev.message as Record<string, unknown> | undefined;
        if (!msg || msg.role !== "assistant") break;
        const assistantId = this.ensureActiveAssistant();
        this.applyAssistantFinal(assistantId, msg);
        break;
      }

      case "tool_execution_start": {
        const toolCallId = String(ev.toolCallId ?? "");
        const toolName = String(ev.toolName ?? "tool");
        const args = (ev.args && typeof ev.args === "object" ? ev.args : {}) as Record<string, unknown>;
        const parsedQuestions = parseAskUserQuestions(args);
        if (parsedQuestions.length > 0) {
          this.activeQuestionnaire = { toolCallId, questions: parsedQuestions };
        }
        const assistantId = this.ensureActiveAssistant();
        this.liveActivity.set(
          parsedQuestions.length > 0 ? "Waiting for your answer…" : `Running ${toolName}…`,
        );
        // Move any pre-tool narration into intermediate steps so the final answer stays clean.
        this.updateAssistant(assistantId, (a) => {
          const prior = a.text.trim();
          if (!prior) return a;
          return {
            ...a,
            intermediateTexts: [...a.intermediateTexts, prior],
            text: "",
            textStreaming: false,
          };
        });
        this.upsertToolCall(assistantId, toolCallId, (existing) => ({
          toolCallId,
          toolName,
          args,
          argsRaw: existing?.argsRaw ?? JSON.stringify(args, null, 2),
          status: "running",
          partialText: existing?.partialText ?? "",
          resultText: existing?.resultText ?? "",
          isError: false,
          durationMs: null,
        }));
        break;
      }

      case "tool_execution_update": {
        const toolCallId = String(ev.toolCallId ?? "");
        const toolName = String(ev.toolName ?? "tool");
        const partial = ev.partialResult as Record<string, unknown> | undefined;
        const partialText = partial ? extractTextContent(partial.content) : "";
        const assistantId = this.ensureActiveAssistant();
        this.upsertToolCall(assistantId, toolCallId, (existing) => ({
          toolCallId,
          toolName: existing?.toolName ?? toolName,
          args: existing?.args ?? ((ev.args as Record<string, unknown>) ?? {}),
          argsRaw: existing?.argsRaw ?? "",
          status: "running",
          partialText,
          resultText: existing?.resultText ?? "",
          isError: false,
          durationMs: null,
        }));
        break;
      }

      case "tool_execution_end": {
        const toolCallId = String(ev.toolCallId ?? "");
        const toolName = String(ev.toolName ?? "tool");
        if (this.activeQuestionnaire?.toolCallId === toolCallId) {
          this.activeQuestionnaire = null;
          // Clear any unanswered prompts belonging to this tool call (e.g. AFK timeout or abort).
          this.extensionUiQueue.update((q) =>
            q.filter((req) => !(req.method === "select" || req.method === "input") || !req.questionnaireContext),
          );
        }
        const isError = ev.isError === true;
        const durationMs = typeof ev.durationMs === "number" ? ev.durationMs : null;
        const result = ev.result as Record<string, unknown> | undefined;
        const resultText = result ? extractTextContent(result.content) : "";
        const assistantId = this.ensureActiveAssistant();
        this.upsertToolCall(assistantId, toolCallId, (existing) => ({
          toolCallId,
          toolName: existing?.toolName ?? toolName,
          args: existing?.args ?? {},
          argsRaw: existing?.argsRaw ?? "",
          status: isError ? "error" : "success",
          partialText: existing?.partialText ?? "",
          resultText: resultText || existing?.partialText || "",
          isError,
          durationMs,
        }));
        if (!isError && toolName.toLowerCase().startsWith("memory_")) {
          this.uiHandlers.onMemoryMutated?.();
        }
        if (!isError && toolName.toLowerCase().startsWith("timer_")) {
          this.uiHandlers.onTimerMutated?.();
        }
        if (!isError && toolName.toLowerCase() === "project_session_dispatch") {
          const details = result?.details as Record<string, unknown> | undefined;
          const targetProject = typeof details?.projectPath === "string" ? details.projectPath : null;
          this.uiHandlers.onSessionDispatched?.(targetProject);
        }
        if (!isError && toolName.toLowerCase() === "artifact_publish") {
          const details = result?.details as Record<string, unknown> | undefined;
          let artId = typeof details?.artifactId === "string" ? details.artifactId : null;
          let artVer = typeof details?.version === "number" ? details.version : null;
          if (!artId && resultText) {
            const m = /Published artifact ".+?" \(id:\s*([a-z0-9-]+),\s*kind:\s*[a-z]+,\s*v(\d+)/i.exec(resultText);
            if (m) {
              artId = m[1];
              artVer = Number.parseInt(m[2], 10) || null;
            }
          }
          this.uiHandlers.onArtifactPublished?.(artId, artVer);
        }
        const lowerTool = toolName.toLowerCase();
        if (
          !isError &&
          (lowerTool === "edit" ||
            lowerTool === "write" ||
            lowerTool === "bash" ||
            lowerTool === "codemode")
        ) {
          this.uiHandlers.onWorkspaceMutated?.();
        }
        this.liveActivity.set("Thinking…");
        break;
      }

      case "queue_update": {
        const steering = Array.isArray(ev.steering) ? (ev.steering as string[]) : [];
        const followUp = Array.isArray(ev.followUp) ? (ev.followUp as string[]) : [];
        animateLayout();
        batch(() => {
          this.steeringQueue.set(steering);
          this.followUpQueue.set(followUp);
        });
        break;
      }

      case "thinking_level_changed":
        if (typeof ev.level === "string") {
          this.thinkingLevel.set(ev.level as ThinkingLevel);
        }
        break;

      case "session_info_changed": {
        const nextName = typeof ev.name === "string" && ev.name.trim() ? ev.name.trim() : null;
        this.sessionName.set(nextName);
        const wsPath = this.workspace()?.path;
        if (wsPath) void this.refreshProjectSessions(wsPath);
        break;
      }

      case "auto_retry_start": {
        const attempt = typeof ev.attempt === "number" ? ev.attempt : 1;
        const max = typeof ev.maxAttempts === "number" ? ev.maxAttempts : 3;
        this.liveActivity.set(`Retrying (${attempt}/${max})…`);
        break;
      }

      case "auto_retry_end":
        if (ev.success === false && typeof ev.finalError === "string") {
          this.errorBanner.set(ev.finalError);
        }
        break;

      case "compaction_start":
        batch(() => {
          this.isCompacting.set(true);
          this.liveActivity.set("Compacting context…");
        });
        break;

      case "compaction_end":
        this.isCompacting.set(false);
        if (!this.isStreaming()) this.liveActivity.set(null);
        void this.syncBranchEntries();
        break;

      case "agent_end":
        if (this.activeAssistantId) {
          this.updateAssistant(this.activeAssistantId, (a) => ({
            ...a,
            thinkingStreaming: false,
            textStreaming: false,
          }));
        }
        break;

      case "agent_settled":
        batch(() => {
          if (this.activeAssistantId) {
            this.updateAssistant(this.activeAssistantId, (a) => ({
              ...a,
              thinkingStreaming: false,
              textStreaming: false,
              settled: true,
            }));
          }
          this.activeAssistantId = null;
          this.activeQuestionnaire = null;
          this.extensionUiQueue.set([]);
          this.isStreaming.set(false);
          this.liveActivity.set(null);
        });
        void Promise.all([this.refreshStats(), this.syncBranchEntries()]).then(() => {
          const wsPath = this.workspace()?.path;
          if (wsPath) void this.refreshProjectSessions(wsPath);
          this.uiHandlers.onWorkspaceMutated?.();
        });
        break;

      case "extension_error":
        if (typeof ev.error === "string") {
          this.appendNotice("warning", "Extension error", ev.error);
        }
        break;
    }
  }

  private appendOptimisticUser(text: string, images?: ImageAttachment[]): void {
    this.lastOptimisticUserText = text;
    this.activeAssistantId = null;
    this.appendUserMessage(text, images);
  }

  private appendUserMessage(text: string, images?: ImageAttachment[]): void {
    const id = `msg-${++this.itemCounter}`;
    this.items.update((list) => [
      ...list,
      {
        id,
        kind: "user",
        text,
        images: images && images.length > 0 ? images : undefined,
        timestamp: Date.now(),
      },
    ]);
  }

  private appendNotice(tone: "info" | "warning" | "danger", title: string, detail: string | null): void {
    const id = `notice-${++this.itemCounter}`;
    this.items.update((list) => [
      ...list,
      { id, kind: "notice", tone, title, detail, timestamp: Date.now() },
    ]);
  }

  private ensureActiveAssistant(): string {
    if (this.activeAssistantId) return this.activeAssistantId;
    const id = `asst-${++this.itemCounter}`;
    this.activeAssistantId = id;
    const item: AssistantMessageItem = {
      id,
      kind: "assistant",
      thinking: "",
      thinkingStreaming: false,
      intermediateTexts: [],
      text: "",
      textStreaming: false,
      toolCalls: [],
      modelLabel: formatModelName(this.currentModel()),
      usage: null,
      stopReason: null,
      errorMessage: null,
      settled: false,
      timestamp: Date.now(),
    };
    this.items.update((list) => [...list, item]);
    return id;
  }

  private updateAssistant(
    id: string,
    updater: (prev: AssistantMessageItem) => AssistantMessageItem,
  ): void {
    this.items.update((list) => {
      const idx = list.findIndex((entry) => entry.id === id);
      if (idx < 0) return list;
      const cur = list[idx];
      if (cur.kind !== "assistant") return list;
      const next = [...list];
      next[idx] = updater(cur);
      return next;
    });
  }

  private applyAssistantDelta(
    assistantId: string,
    sub: Record<string, unknown>,
    usageRaw: unknown,
  ): void {
    const usage =
      usageRaw && typeof usageRaw === "object"
        ? (usageRaw as AssistantMessageItem["usage"])
        : null;

    switch (sub.type) {
      case "thinking_start":
        this.liveActivity.set("Thinking…");
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          thinkingStreaming: true,
          usage: usage ?? a.usage,
        }));
        break;

      case "thinking_delta": {
        const delta = typeof sub.delta === "string" ? sub.delta : "";
        if (!delta) break;
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          thinking: a.thinking + delta,
          thinkingStreaming: true,
          usage: usage ?? a.usage,
        }));
        break;
      }

      case "thinking_end": {
        const content = typeof sub.content === "string" ? sub.content : null;
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          thinking: content ?? a.thinking,
          thinkingStreaming: false,
          usage: usage ?? a.usage,
        }));
        break;
      }

      case "text_start":
        this.liveActivity.set("Responding…");
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          textStreaming: true,
          usage: usage ?? a.usage,
        }));
        break;

      case "text_delta": {
        const delta = typeof sub.delta === "string" ? sub.delta : "";
        if (!delta) break;
        this.liveActivity.set("Responding…");
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          text: a.text + delta,
          textStreaming: true,
          usage: usage ?? a.usage,
        }));
        break;
      }

      case "text_end": {
        const content = typeof sub.content === "string" ? sub.content : null;
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          text: content ?? a.text,
          textStreaming: false,
          usage: usage ?? a.usage,
        }));
        break;
      }

      case "toolcall_start": {
        const toolCallId = String(sub.id ?? `call-${sub.contentIndex ?? 0}`);
        const toolName = String(sub.toolName ?? "tool");
        this.liveActivity.set(`Preparing ${toolName}…`);
        this.upsertToolCall(assistantId, toolCallId, (existing) => ({
          toolCallId,
          toolName,
          args: existing?.args ?? {},
          argsRaw: existing?.argsRaw ?? "",
          status: "preparing",
          partialText: "",
          resultText: "",
          isError: false,
          durationMs: null,
        }));
        break;
      }

      case "toolcall_delta": {
        const delta = typeof sub.delta === "string" ? sub.delta : "";
        if (!delta) break;
        this.updateAssistant(assistantId, (a) => {
          if (a.toolCalls.length === 0) return a;
          const nextCalls = [...a.toolCalls];
          const last = nextCalls[nextCalls.length - 1];
          nextCalls[nextCalls.length - 1] = {
            ...last,
            argsRaw: last.argsRaw + delta,
          };
          return { ...a, toolCalls: nextCalls, usage: usage ?? a.usage };
        });
        break;
      }

      case "toolcall_end": {
        const tc = sub.toolCall as Record<string, unknown> | undefined;
        if (!tc) break;
        const toolCallId = String(tc.id ?? "");
        const toolName = String(tc.name ?? "tool");
        const args =
          tc.arguments && typeof tc.arguments === "object"
            ? (tc.arguments as Record<string, unknown>)
            : {};
        this.upsertToolCall(assistantId, toolCallId, (existing) => ({
          toolCallId: toolCallId || existing?.toolCallId || `call-${Date.now()}`,
          toolName,
          args,
          argsRaw: JSON.stringify(args, null, 2),
          status: existing?.status === "running" ? "running" : "preparing",
          partialText: existing?.partialText ?? "",
          resultText: existing?.resultText ?? "",
          isError: false,
          durationMs: null,
        }));
        break;
      }

      case "error": {
        const errText =
          typeof sub.error === "string"
            ? sub.error
            : sub.error && typeof sub.error === "object" && typeof (sub.error as Record<string, unknown>).errorMessage === "string"
              ? String((sub.error as Record<string, unknown>).errorMessage)
              : "Provider stream failed.";
        this.updateAssistant(assistantId, (a) => ({
          ...a,
          thinkingStreaming: false,
          textStreaming: false,
          errorMessage: errText,
        }));
        break;
      }
    }
  }

  private applyAssistantFinal(assistantId: string, msg: Record<string, unknown>): void {
    const content = Array.isArray(msg.content) ? msg.content : [];
    const textBlocks: string[] = [];
    const thinkingBlocks: string[] = [];

    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        textBlocks.push(b.text);
      } else if (b.type === "thinking" && typeof b.thinking === "string") {
        thinkingBlocks.push(b.thinking);
      }
    }

    const finalText = textBlocks.join("\n\n");
    const finalThinking = thinkingBlocks.join("\n\n");
    const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : null;
    const errorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : null;
    const usage =
      msg.usage && typeof msg.usage === "object"
        ? (msg.usage as AssistantMessageItem["usage"])
        : null;

    this.updateAssistant(assistantId, (a) => ({
      ...a,
      text: finalText || a.text,
      thinking: finalThinking || a.thinking,
      textStreaming: false,
      thinkingStreaming: false,
      stopReason,
      errorMessage: errorMessage ?? a.errorMessage,
      usage: usage ?? a.usage,
    }));
  }

  private upsertToolCall(
    assistantId: string,
    toolCallId: string,
    build: (existing: ToolExecutionItem | undefined) => ToolExecutionItem,
  ): void {
    this.updateAssistant(assistantId, (a) => {
      const idx = a.toolCalls.findIndex((t) => t.toolCallId === toolCallId);
      const nextCalls = [...a.toolCalls];
      if (idx >= 0) {
        nextCalls[idx] = build(nextCalls[idx]);
      } else {
        nextCalls.push(build(undefined));
      }
      return { ...a, toolCalls: nextCalls };
    });
  }
}

export const sessionStore = new SessionStore();
