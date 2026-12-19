---
name: nsp-sessions
description: Search and inspect past conversation history across all NSP Desktop projects and the Always-On Bot, or dispatch new persistent background sessions inside any project (visible in the left sidebar without interrupting the user's current foreground view).
---

# Cross-Project Session History & Background Project Dispatch

NSP Desktop exposes native tools directly through its built-in bridge extension so the Always-On Bot (and any session) can safely query desktop conversation history across all added projects and dispatch background work into specific projects without hijacking the user's active view.

## 1. Querying Conversation History Across Desktop Projects

Do **not** manually guess encoded `~/.pi/agent/sessions/--...--/*.jsonl` paths or dump giant raw `.jsonl` files with `bash`/`read`. Use the dedicated structured tools instead — they automatically honor NSP's added-projects list, follow Pi's active conversation branch (skipping undone turns), and keep context bounded:

1. **`session_list({ project?, includeBot?, limit? })`**
   - Lists persisted sessions newest-first across all projects added in NSP Desktop (or filtered by a project name such as `"nsp"`, a full path, or `"bot"`).
   - Also flags any background-dispatched sessions currently `[RUNNING]` or `[ERROR]`.
2. **`session_search({ query, project?, includeBot?, limit? })`**
   - Searches across session titles, user prompts, assistant replies, and the Bot timeline (`includeBot` defaults to `true` when `project` is omitted).
   - Returns matching session IDs, turn offsets, timestamps, and compact context snippets.
3. **`session_read({ session, offset?, tail?, limit?, includeTools? })`**
   - Reads cleaned messages from a specific session ID (full or unique prefix), `.jsonl` path, or `"bot:timeline"`.
   - Use `tail: true` to inspect the latest conclusion/outcome quickly, or paginate with `offset` + `limit`.
   - Keep `includeTools: false` (default) unless you specifically need to verify which tools/commands were executed.

### Recommended Recall Workflow
- Start with **`memory_search` / `memory_read`** if you want durable preferences or decisions already distilled into memory.
- Use **`session_search`** when the user asks "what did we do/decide/fix in project X?" or "find that earlier conversation about Y".
- Follow up with **`session_read`** on the top 1–2 matching session IDs (`tail: true` or around the matched `turnIndex`) before synthesizing a concise answer citing the project and session title.

## 2. Dispatching a Background Session Inside a Project

When the user asks you to kick off work inside a specific project (e.g. investigate a bug, write a refactor, run an audit, draft a PR) without leaving the Bot or interrupting their current foreground view, use **`project_session_dispatch`**:

```text
project_session_dispatch({
  project: "<project name or canonical path>",
  title: "<short clear title for the sidebar>",
  prompt: "<complete, self-contained task instruction>"
})
```

### How It Works
- **Immediate sidebar visibility**: NSP pre-creates a real persistent Pi session (`.jsonl`) inside that project's session store with the given `title`, so it appears in the left sidebar under that project right away with a live running indicator.
- **Non-blocking & non-intrusive**: Runs asynchronously in a detached background Pi process rooted at that project's directory (with that project's own `MEMORY.md`, `AGENTS.md`, and `.pi` config). The user's foreground view is **never** auto-switched — they can click into the session whenever they choose and continue chatting in the same thread.
- **Self-contained prompts**: Because the new session starts with a fresh transcript, include all relevant context, file paths, constraints, and expected deliverables inside `prompt`.

### Checking Progress & Reading Results
- Call **`project_session_status({ dispatchId?, sessionId?, project? })`** to check whether dispatched sessions are `running`, `completed`, or `error`, along with duration and a concise summary.
- Call **`session_read({ session: "<sessionId>", tail: true })`** to inspect the full final reply of a completed background session.

## 3. Choosing Between `project_session_dispatch` vs `timer_create`
- Use **`project_session_dispatch`** for **immediate work** that should live as a real persistent session inside a project's sidebar so the user can open and continue it later.
- Use **`timer_create`** for **delayed, recurring, or scheduled** tasks (reminders, daily briefings, periodic checks, or Memory Dreaming) that should wake up on a schedule and post report cards into the Bot timeline.
