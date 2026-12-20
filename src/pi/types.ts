export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

import { bi } from "../i18n";

export interface PiModel {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens?: number;
  total?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface SessionStats {
  sessionId?: string;
  sessionFile?: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
  cost: number;
  contextUsage?: ContextUsage;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  isGit: boolean;
  gitBranch: string | null;
}

export interface SessionEntry {
  id: string;
  path: string;
  cwd: string;
  name: string | null;
  firstMessage: string;
  parentSessionPath: string | null;
  createdMs: number;
  modifiedMs: number;
  messageCount: number;
  /** True when this is the active, not-yet-persisted fresh session in Pi. */
  isDraft?: boolean;
}

export interface ProjectEntry {
  path: string;
  name: string;
  isGit: boolean;
  gitBranch: string | null;
  lastActivityMs: number;
  sessionCount: number;
  sessionsLoaded: boolean;
  sessions: SessionEntry[];
  pinned: boolean;
}

export type ToolStatus = "preparing" | "running" | "success" | "error";

export interface ToolExecutionItem {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  argsRaw: string;
  status: ToolStatus;
  partialText: string;
  resultText: string;
  isError: boolean;
  durationMs: number | null;
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  /** Standard base64-encoded image bytes (without `data:` prefix) for Pi RPC `ImageContent`. */
  data: string;
  /** Ready-to-render `data:<mimeType>;base64,<data>` URI for `<Image>`. */
  previewUri: string;
  sizeBytes: number;
}

export interface UserMessageItem {
  id: string;
  kind: "user";
  text: string;
  images?: ImageAttachment[];
  timestamp: number;
  /** Stable Pi session tree entry ID for per-message Undo and Fork actions. */
  entryId?: string | null;
}

export interface BranchUserEntry {
  entryId: string;
  parentId: string | null;
  text: string;
  timestamp: number;
}

export interface RedoHistoryPoint {
  leafId: string;
  restoredText: string;
}

export interface AssistantMessageItem {
  id: string;
  kind: "assistant";
  thinking: string;
  thinkingStreaming: boolean;
  /** Pre-tool assistant narration from earlier sub-turns inside a multi-step run. */
  intermediateTexts: string[];
  text: string;
  textStreaming: boolean;
  toolCalls: ToolExecutionItem[];
  modelLabel: string | null;
  usage: TokenUsage | null;
  stopReason: string | null;
  errorMessage: string | null;
  settled: boolean;
  timestamp: number;
}

export interface NoticeMessageItem {
  id: string;
  kind: "notice";
  tone: "info" | "warning" | "danger";
  title: string;
  detail: string | null;
  timestamp: number;
}

export type SlashCommandSource = "workflow" | "client" | "extension" | "prompt" | "skill";

export interface SlashCommandItem {
  /** Command invocation name without leading `/` (e.g. `"goal"`, `"compact"`, `"skill:review"`). */
  name: string;
  /** Optional argument hint rendered beside the command name (e.g. `"<objective>"`). */
  argsHint?: string;
  /** Short one-line description shown in the slash palette. */
  description: string;
  /** Origin category of the command. */
  source: SlashCommandSource;
  /** When true, confirming from the palette inserts `/name ` into the composer instead of submitting immediately. */
  takesArgs?: boolean;
  /** Optional resource scope (`"user"` | `"project"`). */
  scope?: string;
}

export interface AskUserOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskUserQuestion {
  header?: string;
  question: string;
  options: AskUserOption[];
  multiSelect?: boolean;
}

export interface QuestionnaireContext {
  questionIndex: number;
  totalQuestions: number;
  question: AskUserQuestion;
}

export type ExtensionUiRequest =
  | {
      id: string;
      method: "select";
      title: string;
      options: string[];
      timeout?: number;
      questionnaireContext?: QuestionnaireContext;
    }
  | {
      id: string;
      method: "confirm";
      title: string;
      message: string;
      timeout?: number;
    }
  | {
      id: string;
      method: "input";
      title: string;
      placeholder?: string;
      timeout?: number;
      questionnaireContext?: QuestionnaireContext;
    }
  | {
      id: string;
      method: "editor";
      title: string;
      prefill?: string;
      timeout?: number;
    };

/** Extracts structured questions from `ask_user_question`-style tool arguments. */
export function parseAskUserQuestions(args: Record<string, unknown>): AskUserQuestion[] {
  if (!Array.isArray(args.questions)) return [];
  const out: AskUserQuestion[] = [];
  for (const raw of args.questions) {
    if (!raw || typeof raw !== "object") continue;
    const q = raw as Record<string, unknown>;
    const question = typeof q.question === "string" ? q.question.trim() : "";
    if (!question) continue;
    const header =
      typeof q.header === "string" && q.header.trim().length > 0 ? q.header.trim() : undefined;
    const multiSelect = q.multiSelect === true;
    const options: AskUserOption[] = [];
    if (Array.isArray(q.options)) {
      for (const optRaw of q.options) {
        if (!optRaw || typeof optRaw !== "object") continue;
        const o = optRaw as Record<string, unknown>;
        const label = typeof o.label === "string" ? o.label.trim() : "";
        if (!label) continue;
        const description = typeof o.description === "string" ? o.description.trim() : "";
        const preview =
          typeof o.preview === "string" && o.preview.trim().length > 0 ? o.preview : undefined;
        options.push({ label, description, preview });
      }
    }
    out.push({ header, question, options, multiSelect });
  }
  return out;
}

export type TranscriptItem = UserMessageItem | AssistantMessageItem | NoticeMessageItem;

export type ConnectionState = "idle" | "connecting" | "connected" | "error";
export type AppearanceMode = "system" | "light" | "dark";

export interface RpcResponseRecord {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

/** Extract plain text from a Pi content field (string or array of content blocks). */
export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

/** Display title for a session row: explicit name, first prompt, or fallback. */
export function sessionDisplayTitle(session: Pick<SessionEntry, "name" | "firstMessage">): string {
  const explicit = session.name?.trim();
  if (explicit) return explicit;
  const first = session.firstMessage.trim();
  if (first) return first;
  return bi("New session", "新会话");
}

/** Format a compact human-readable model label. */
export function formatModelName(model: PiModel | null): string {
  if (!model) return bi("No model", "未选模型");
  return model.name && model.name.trim().length > 0 ? model.name : model.id;
}

/** Stable select value encoding provider + modelId. */
export function modelKey(provider: string, modelId: string): string {
  return `${provider}::${modelId}`;
}

export function parseModelKey(key: string): { provider: string; modelId: string } | null {
  const idx = key.indexOf("::");
  if (idx <= 0) return null;
  return {
    provider: key.slice(0, idx),
    modelId: key.slice(idx + 2),
  };
}

/** Format large token counts compactly (e.g. 12.4k). */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Format USD cost compactly. */
export function formatCost(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/** Format elapsed tool duration in ms/s. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Compact monospace-friendly relative timestamp for session rows. */
export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return bi("now", "刚刚");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return bi(`${diffMin}m`, `${diffMin}分钟`);
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return bi(`${diffHours}h`, `${diffHours}小时`);
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return bi(`${diffDays}d`, `${diffDays}天`);
  const d = new Date(timestampMs);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const sameYear = d.getFullYear() === new Date(nowMs).getFullYear();
  if (sameYear) {
    return bi(`${months[d.getMonth()]} ${d.getDate()}`, `${d.getMonth() + 1}月${d.getDate()}日`);
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/** Summarize a tool call into one crisp line for its card header. */
export function summarizeToolTarget(toolName: string, args: Record<string, unknown>): string {
  const name = toolName.toLowerCase();
  if (name === "bash" && typeof args.command === "string") {
    const firstLine = args.command.split("\n")[0]?.trim() ?? "";
    return firstLine || "shell command";
  }
  if (name.startsWith("memory_")) {
    const scope = typeof args.scope === "string" ? args.scope : "project";
    if (name === "memory_search" && typeof args.query === "string") {
      return `${scope} · "${args.query.slice(0, 48)}"`;
    }
    if (typeof args.slug === "string" && args.slug.trim()) {
      return `${scope}/notes/${args.slug.trim()}`;
    }
    if (args.target === "list") return `${scope}/notes/`;
    return `${scope}/MEMORY.md`;
  }
  if (name.startsWith("timer_")) {
    if (name === "timer_list") return "scheduled timers";
    if (typeof args.name === "string" && args.name.trim()) {
      const sched = typeof args.scheduleKind === "string" ? ` · ${args.scheduleKind}` : "";
      return `${args.name.trim()}${sched}`;
    }
    if (typeof args.id === "string" && args.id.trim()) {
      return args.id.trim();
    }
    return "bot scheduler";
  }
  const questions = parseAskUserQuestions(args);
  if (questions.length > 0) {
    if (questions.length === 1) {
      const q = questions[0];
      const text = q.header ? `${q.header}: ${q.question}` : q.question;
      return text.length > 72 ? `${text.slice(0, 71)}…` : text;
    }
    const labels = questions.map((q) => q.header || q.question).join(", ");
    const summary = `${questions.length} questions · ${labels}`;
    return summary.length > 72 ? `${summary.slice(0, 71)}…` : summary;
  }
  if (typeof args.path === "string" && args.path.trim().length > 0) {
    return args.path.trim();
  }
  if (typeof args.file_path === "string" && args.file_path.trim().length > 0) {
    return args.file_path.trim();
  }
  if (typeof args.command === "string" && args.command.trim().length > 0) {
    return args.command.trim();
  }
  const keys = Object.keys(args);
  if (keys.length === 0) return "running…";
  const firstVal = args[keys[0]];
  if (typeof firstVal === "string" && firstVal.length > 0) {
    return firstVal.slice(0, 72);
  }
  return keys.join(", ");
}

/** Infer code language hint for DiffView from a file path. */
export function languageFromPath(filePath: string | null | undefined): string | null {
  if (!filePath) return null;
  const idx = filePath.lastIndexOf(".");
  if (idx < 0 || idx === filePath.length - 1) return null;
  return filePath.slice(idx + 1).toLowerCase();
}

/** Extracts Pi `ImageContent` blocks from a user message's `content` array. */
export function extractImageAttachments(
  content: unknown,
  idPrefix: string,
): ImageAttachment[] {
  if (!Array.isArray(content)) return [];
  const out: ImageAttachment[] = [];
  let idx = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type !== "image" || typeof b.data !== "string" || !b.data) continue;
    const mimeType =
      typeof b.mimeType === "string" && b.mimeType.startsWith("image/")
        ? b.mimeType
        : "image/png";
    const ext = mimeType.split("/")[1] || "png";
    idx += 1;
    out.push({
      id: `${idPrefix}-img-${idx}`,
      name: `image-${idx}.${ext}`,
      mimeType,
      data: b.data,
      previewUri: `data:${mimeType};base64,${b.data}`,
      sizeBytes: Math.floor((b.data.length * 3) / 4),
    });
  }
  return out;
}

/**
 * Converts Pi's `get_messages` response (`AgentMessage[]`) into NSP's `TranscriptItem[]`,
 * merging consecutive assistant + toolResult messages into unified turns matching live streaming.
 */
export function hydrateMessagesToTranscript(
  messages: unknown[],
  idPrefix = "hist",
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let seq = 0;

  const currentAssistant = (): AssistantMessageItem | null => {
    const last = items[items.length - 1];
    return last && last.kind === "assistant" ? last : null;
  };

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";
    const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : Date.now();

    if (role === "system") continue;

    if (role === "user") {
      const text = extractTextContent(msg.content).trim();
      const images = extractImageAttachments(msg.content, `${idPrefix}-u-${seq + 1}`);
      if (!text && images.length === 0) continue;
      items.push({
        id: `${idPrefix}-u-${++seq}`,
        kind: "user",
        text,
        images: images.length > 0 ? images : undefined,
        timestamp,
      });
      continue;
    }

    if (role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const newToolCalls: ToolExecutionItem[] = [];

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          thinkingParts.push(b.thinking);
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          textParts.push(b.text);
        } else if (b.type === "toolCall") {
          const toolCallId = String(b.id ?? `call-${++seq}`);
          const toolName = String(b.name ?? "tool");
          const args =
            b.arguments && typeof b.arguments === "object"
              ? (b.arguments as Record<string, unknown>)
              : {};
          newToolCalls.push({
            toolCallId,
            toolName,
            args,
            argsRaw: JSON.stringify(args, null, 2),
            status: "success",
            partialText: "",
            resultText: "",
            isError: false,
            durationMs: null,
          });
        }
      }

      const thinkingChunk = thinkingParts.join("\n\n");
      const textChunk = textParts.join("\n\n");
      const modelLabel =
        typeof msg.model === "string" && msg.model.trim().length > 0 ? msg.model : null;
      const usage =
        msg.usage && typeof msg.usage === "object" ? (msg.usage as TokenUsage) : null;
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : null;
      const errorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : null;

      const existing = currentAssistant();
      if (existing) {
        if (thinkingChunk) {
          existing.thinking = existing.thinking
            ? `${existing.thinking}\n\n${thinkingChunk}`
            : thinkingChunk;
        }
        if (textChunk) {
          // If the previous sub-turn already ran tools, treat its narration as intermediate
          // and promote this later sub-turn's text to be the visible final reply.
          if (existing.text.trim().length > 0 && existing.toolCalls.length > 0) {
            existing.intermediateTexts = [...existing.intermediateTexts, existing.text.trim()];
            existing.text = textChunk;
          } else {
            existing.text = existing.text ? `${existing.text}\n\n${textChunk}` : textChunk;
          }
        }
        if (newToolCalls.length > 0) {
          existing.toolCalls = [...existing.toolCalls, ...newToolCalls];
        }
        if (modelLabel) existing.modelLabel = modelLabel;
        if (usage) existing.usage = usage;
        if (stopReason) existing.stopReason = stopReason;
        if (errorMessage) existing.errorMessage = errorMessage;
        existing.timestamp = timestamp;
      } else {
        items.push({
          id: `${idPrefix}-a-${++seq}`,
          kind: "assistant",
          thinking: thinkingChunk,
          thinkingStreaming: false,
          intermediateTexts: [],
          text: textChunk,
          textStreaming: false,
          toolCalls: newToolCalls,
          modelLabel,
          usage,
          stopReason,
          errorMessage,
          settled: true,
          timestamp,
        });
      }
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = String(msg.toolCallId ?? "");
      const toolName = String(msg.toolName ?? "tool");
      const resultText = extractTextContent(msg.content);
      const isError = msg.isError === true;

      // Attach result to the matching tool call in the preceding assistant turn.
      for (let i = items.length - 1; i >= 0; i--) {
        const entry = items[i];
        if (entry.kind !== "assistant") break;
        const tc = entry.toolCalls.find((t) => t.toolCallId === toolCallId);
        if (tc) {
          tc.resultText = resultText;
          tc.isError = isError;
          tc.status = isError ? "error" : "success";
          break;
        }
      }
      // If tool result had no matching assistant card, ignore silently unless errored.
      if (!currentAssistant() && isError && resultText) {
        items.push({
          id: `${idPrefix}-tr-${++seq}`,
          kind: "notice",
          tone: "danger",
          title: `Tool error (${toolName})`,
          detail: resultText,
          timestamp,
        });
      }
      continue;
    }

    if (role === "compactionSummary") {
      const tokensBefore = typeof msg.tokensBefore === "number" ? msg.tokensBefore : null;
      const summary = typeof msg.summary === "string" ? msg.summary.trim() : "";
      items.push({
        id: `${idPrefix}-c-${++seq}`,
        kind: "notice",
        tone: "info",
        title:
          tokensBefore !== null
            ? `Context compacted (${formatTokens(tokensBefore)} tokens before)`
            : "Context compacted",
        detail: summary ? (summary.length > 260 ? `${summary.slice(0, 260)}…` : summary) : null,
        timestamp,
      });
      continue;
    }

    if (role === "branchSummary") {
      const summary = typeof msg.summary === "string" ? msg.summary.trim() : "";
      items.push({
        id: `${idPrefix}-b-${++seq}`,
        kind: "notice",
        tone: "info",
        title: "Branch summary",
        detail: summary ? (summary.length > 260 ? `${summary.slice(0, 260)}…` : summary) : null,
        timestamp,
      });
      continue;
    }

    if (role === "bashExecution") {
      const command = typeof msg.command === "string" ? msg.command : "";
      const output = typeof msg.output === "string" ? msg.output.trim() : "";
      const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : 0;
      items.push({
        id: `${idPrefix}-sh-${++seq}`,
        kind: "notice",
        tone: exitCode !== 0 ? "warning" : "info",
        title: `$ ${command || "bash"}`,
        detail: output ? (output.length > 320 ? `${output.slice(0, 320)}…` : output) : null,
        timestamp,
      });
      continue;
    }

    if (role === "custom" && msg.display !== false) {
      const customType = typeof msg.customType === "string" ? msg.customType : "Extension";
      const text = extractTextContent(msg.content).trim();
      if (text) {
        items.push({
          id: `${idPrefix}-ext-${++seq}`,
          kind: "notice",
          tone: "info",
          title: customType,
          detail: text,
          timestamp,
        });
      }
    }
  }

  return items;
}

export interface PublishedArtifactRef {
  id: string;
  title: string;
  kind: string;
  version: number;
  sizeLabel: string | null;
}

const ARTIFACT_PUBLISH_TEXT_RE =
  /Published artifact "(.+?)" \(id:\s*([a-z0-9-]+),\s*kind:\s*([a-z]+),\s*v(\d+)(?:,\s*([^)]+))?\)/i;

/** Extracts a published Artifact reference from a completed `artifact_publish` tool call. */
export function extractPublishedArtifactRef(tool: ToolExecutionItem): PublishedArtifactRef | null {
  if (tool.toolName.toLowerCase() !== "artifact_publish" || tool.status !== "success" || tool.isError) {
    return null;
  }
  const match = ARTIFACT_PUBLISH_TEXT_RE.exec(tool.resultText || "");
  if (match) {
    return {
      title: match[1].trim(),
      id: match[2].trim(),
      kind: match[3].trim().toLowerCase(),
      version: Math.max(1, Number.parseInt(match[4], 10) || 1),
      sizeLabel: match[5]?.trim() || null,
    };
  }
  const argTitle = typeof tool.args.title === "string" ? tool.args.title.trim() : "";
  const argId = typeof tool.args.id === "string" ? tool.args.id.trim() : "";
  if (!argTitle && !argId) return null;
  const fallbackId =
    argId ||
    argTitle
      .toLowerCase()
      .replace(/[\s._/\\]+/g, "-")
      .replace(/[^a-z0-9-]/g, "")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "");
  if (!fallbackId) return null;
  return {
    id: fallbackId,
    title: argTitle || fallbackId,
    kind: typeof tool.args.kind === "string" ? tool.args.kind.toLowerCase() : "html",
    version: 1,
    sizeLabel: null,
  };
}

/**
 * Walks Pi's `get_entries` tree from `leafId` back to the root to extract the active branch's
 * user messages in chronological order (both full-branch and post-compaction views).
 */
export function extractActiveBranchUserEntries(
  entries: unknown[],
  leafId: string | null,
): {
  all: BranchUserEntry[];
  postCompaction: BranchUserEntry[];
  leafIsUser: boolean;
} {
  if (!leafId || !Array.isArray(entries) || entries.length === 0) {
    return { all: [], postCompaction: [], leafIsUser: false };
  }

  const byId = new Map<string, Record<string, unknown>>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id === "string" && rec.id) {
      byId.set(rec.id, rec);
    }
  }

  // Reconstruct the active path from leaf back to root, protecting against cycles.
  const reversedPath: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  let cursor: string | null = leafId;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const entry = byId.get(cursor);
    if (!entry) break;
    reversedPath.push(entry);
    cursor = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
  }

  const branch = reversedPath.reverse();
  const leaf = branch[branch.length - 1];
  const leafMsg =
    leaf?.type === "message" && leaf.message && typeof leaf.message === "object"
      ? (leaf.message as Record<string, unknown>)
      : null;
  const leafIsUser = leafMsg?.role === "user";

  // Respect latest compaction boundary when aligning with `get_messages` transcript items.
  let keptStartIndex = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "compaction") {
      const firstKeptId = typeof entry.firstKeptEntryId === "string" ? entry.firstKeptEntryId : null;
      if (firstKeptId) {
        const idx = branch.findIndex((e) => e.id === firstKeptId);
        keptStartIndex = idx >= 0 ? idx : i + 1;
      } else {
        keptStartIndex = i + 1;
      }
      break;
    }
  }

  const all: BranchUserEntry[] = [];
  const postCompaction: BranchUserEntry[] = [];

  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    const msg = entry.message as Record<string, unknown>;
    if (msg.role !== "user") continue;
    const text = extractTextContent(msg.content).trim();
    const hasImages =
      Array.isArray(msg.content) &&
      msg.content.some(
        (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "image",
      );
    const display = text || (hasImages ? "[Image attachment]" : "");
    if (!display) continue;
    const parsedTs =
      typeof msg.timestamp === "number"
        ? msg.timestamp
        : typeof entry.timestamp === "string"
          ? Date.parse(entry.timestamp) || Date.now()
          : Date.now();
    const userEntry: BranchUserEntry = {
      entryId: String(entry.id),
      parentId: typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null,
      text: display,
      timestamp: parsedTs,
    };
    all.push(userEntry);
    if (i >= keptStartIndex) {
      postCompaction.push(userEntry);
    }
  }

  return { all, postCompaction, leafIsUser };
}
