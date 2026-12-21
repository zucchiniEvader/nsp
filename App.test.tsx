import { expect, open, test } from "nsh/test";

const TEST_PROJECT_PATH = process.env.NSP_TEST_REPO_DIR || process.env.PWD || ".";
const SEEDED_STORAGE = {
  "nsp.projects.v2": JSON.stringify([TEST_PROJECT_PATH]),
  "nsp.lastWorkspace.v2": TEST_PROJECT_PATH,
};

test("starts empty without scanning Pi directories until a project is explicitly added", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
  });

  await app.waitFor("text:Add a project to start", { timeout: 5000 });
  expect(app.texts()).toContain("NSP");
  expect(app.texts()).toContain("PROJECTS");
  expect(app.texts()).toContain("No projects added yet.");
  expect(app.shows("id:project-row-nsp")).toBe(false);

  // Explicitly add a project via Enter path… dialog and verify Pi connects.
  await app.press("id:empty-enter-path");
  await app.waitFor("id:workspace-path-input", { timeout: 3000 });
  await app.type("id:workspace-path-input", TEST_PROJECT_PATH);
  await app.press("role:button[Open]");

  await app.waitFor("text:Ready", { timeout: 5000 });
  expect(app.shows("id:project-row-nsp")).toBe(true);
  expect(app.texts()).toContain("Map this codebase");
  expect(app.texts()).toContain("Claude Sonnet 4.5");
});

test("collapses intermediate thinking and tools on settle, and expands them on click", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });
  await app.type("id:composer-input", "Update RPC timeout");
  await app.press("id:send-button");

  // Wait for final settled answer.
  await app.waitFor("text:Copy", { timeout: 5000 });

  // Once settled, intermediate steps collapse by default into one concise summary row,
  // leaving the final Markdown answer clean and prominent.
  await app.waitFor("text:Thought · 2 tools (bash, edit)", { timeout: 3000 });
  await app.waitFor("text:git status -sb", { state: "gone", timeout: 3000 });
  expect(app.shows("text:THOUGHT PROCESS")).toBe(false);

  // Expanding intermediate steps reveals Thought Process and both tool calls.
  await app.press("id:toggle-intermediate-steps");
  await app.waitFor("text:THOUGHT PROCESS", { timeout: 3000 });
  await app.waitFor("text:git status -sb", { timeout: 3000 });
  await app.waitFor("text:src/config.ts", { timeout: 3000 });

  // Expand the edit tool call card to reveal the native DiffView.
  await app.press("label:Toggle edit tool details");
  await app.waitFor("text:Applied edit to src/config.ts", { timeout: 3000 });

  // Expand the thinking disclosure.
  await app.press("label:Toggle thought process");
  await app.waitFor(
    "text:Checking project structure and validating the requested edit before responding.",
    { timeout: 3000 },
  );
});

test("supports steer, follow-up queue, and stop restoring queued messages", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });
  await app.type("id:composer-input", "Run slow audit");
  await app.press("id:send-button");

  await app.waitFor("id:stop-button", { timeout: 5000 });
  // While streaming, intermediate steps stay collapsed by default so long tool runs do not grow vertically.
  await app.waitFor("id:toggle-intermediate-steps", { timeout: 4000 });
  expect(app.shows("text:git status -sb")).toBe(false);

  // Queue a steering instruction while Pi is streaming.
  await app.type("id:composer-input", "Focus on tests first");
  await app.press("id:steer-button");
  await app.waitFor("text:Queued instructions", { timeout: 3000 });
  await app.waitFor("text:Focus on tests first", { timeout: 3000 });

  // Queue a follow-up instruction.
  await app.type("id:composer-input", "Then summarize findings");
  await app.press("id:followup-button");
  await app.waitFor("text:Then summarize findings", { timeout: 3000 });

  // Stop should clear the queue and restore idle composer state.
  await app.press("id:stop-button");
  await app.waitFor("id:send-button", { timeout: 5000 });
});

test("manages projects, session rename, filter, composer telemetry, and model switching", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });
  await app.waitFor("id:active-session-menu", { timeout: 5000 });

  // Rename active session via the active session row's overflow menu.
  await app.press("id:active-session-menu");
  await app.waitFor("text:Rename session…", { timeout: 3000 });
  await app.press("text:Rename session…");
  await app.waitFor("id:rename-session-input", { timeout: 3000 });
  await app.type("id:rename-session-input", "Sidebar Architecture");
  await app.press("id:rename-session-save");

  await app.waitFor("text:Sidebar Architecture", { timeout: 3000 });

  // Filter projects & sessions directly in the always-visible sidebar search input.
  await app.waitFor("id:sidebar-filter-input", { timeout: 3000 });
  await app.type("id:sidebar-filter-input", "Sidebar Architecture");
  expect(app.shows("text:Sidebar Architecture")).toBe(true);

  await app.clear("id:sidebar-filter-input");
  await app.type("id:sidebar-filter-input", "no-such-project-xyz");
  await app.waitFor("text:No matching projects or sessions.", { timeout: 3000 });
  await app.press("id:clear-sidebar-filter-btn");
  await app.waitFor("text:Sidebar Architecture", { timeout: 3000 });

  // Open session telemetry popover from the composer footer.
  await app.press("id:session-telemetry-toggle");
  await app.waitFor("text:Est. cost", { timeout: 3000 });
  await app.press("id:session-telemetry-toggle");

  // Switch model directly from the composer's model picker.
  await app.press("id:model-select");
  await app.waitFor("text:Gemini 3 Pro", { timeout: 3000 });
  await app.press("text:Gemini 3 Pro");
  await app.waitFor("text:Gemini 3 Pro", { timeout: 3000 });
});

test("opens settings dialog with appearance and shortcuts tabs, toggles sidebar, and validates paths", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // Open unified Settings dialog from sidebar footer, test appearance & shortcuts tabs.
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("id:settings-pi-version", { timeout: 3000 });
  await app.waitFor("text:CLI binary", { timeout: 3000 });
  await app.press("label:Dark appearance");
  await app.press("id:settings-tab-shortcuts");
  await app.waitFor("text:Open settings", { timeout: 3000 });
  await app.press("role:button[Done]");

  // Collapse and re-expand sidebar.
  await app.press("label:Hide sidebar");
  await app.waitFor("label:Show sidebar", { timeout: 3000 });
  await app.press("label:Show sidebar");
  await app.waitFor("label:Hide sidebar", { timeout: 3000 });

  // Open workspace path dialog via '+' add-project menu and verify invalid path shows helpful error.
  await app.press("id:add-project-btn");
  await app.waitFor("text:Enter path…", { timeout: 3000 });
  await app.press("text:Enter path…");
  await app.waitFor("id:workspace-path-input", { timeout: 3000 });
  await app.clear("id:workspace-path-input");
  await app.type("id:workspace-path-input", "/nonexistent/nsp/workspace");
  await app.press("role:button[Open]");
  await app.waitFor("text:/Directory does not exist/", { timeout: 3000 });
  await app.press("role:button[Cancel]");
});

test("searches Pi plugin catalog, installs a package, manages installed tab, and removes it", async () => {
  const catalogFixtures = [
    {
      downloads: { monthly: 2_599_149, weekly: 723_385 },
      updated: "2026-12-18T11:36:17.251Z",
      package: {
        name: "pi-mcp-adapter",
        version: "7.0.1",
        description: "MCP (Model Context Protocol) adapter extension for Pi coding agent",
        keywords: ["pi-package", "mcp", "extension"],
        publisher: { username: "nicopreme" },
        links: {
          npm: "https://www.npmjs.com/package/pi-mcp-adapter",
          repository: "https://github.com/nicopreme/pi-mcp-adapter",
        },
      },
    },
    {
      downloads: { monthly: 840_200, weekly: 192_000 },
      updated: "2026-12-17T08:10:00.000Z",
      package: {
        name: "pi-subagents",
        version: "2.3.0",
        description: "Parallel subagent orchestration extension and skills for Pi",
        keywords: ["pi-package", "subagents", "skills"],
        publisher: { username: "earendil" },
        links: {
          npm: "https://www.npmjs.com/package/pi-subagents",
        },
      },
    },
  ];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
    network: {
      "GET https://registry.npmjs.org/*": (req) => {
        const lower = req.url.toLowerCase();
        const filtered = lower.includes("subagent")
          ? catalogFixtures.filter((o) => o.package.name.includes("subagent"))
          : catalogFixtures;
        return {
          status: 200,
          body: { total: filtered.length, objects: filtered },
        };
      },
    },
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // Open Plugins marketplace from sidebar footer.
  await app.press("id:sidebar-plugins-btn");
  await app.waitFor("text:pi.dev/packages", { timeout: 3000 });
  await app.waitFor("text:pi-mcp-adapter", { timeout: 5000 });
  expect(app.shows("text:pi-subagents")).toBe(true);

  // Search catalog for "subagent".
  await app.type("id:plugins-search-input", "subagent");
  await app.submit("id:plugins-search-input");
  await app.waitFor("text:pi-mcp-adapter", { state: "gone", timeout: 5000 });
  expect(app.shows("text:pi-subagents")).toBe(true);

  // Install pi-subagents and verify Reload Pi banner + Installed tab.
  await app.press("id:install-pkg-pi-subagents");
  await app.waitFor("text:Installed npm:pi-subagents", { timeout: 5000 });
  await app.waitFor("id:plugins-reload-pi", { timeout: 3000 });
  await app.waitFor("id:remove-pkg-pi-subagents", { timeout: 3000 });

  // Switch to Installed tab and remove the package cleanly.
  await app.press("text:Installed (1)");
  await app.waitFor("id:installed-pkg-pi-subagents", { timeout: 3000 });
  await app.press("id:installed-remove-pi-subagents");
  await app.waitFor("text:Removed npm:pi-subagents", { timeout: 5000 });
  await app.waitFor("text:No Pi packages installed yet", { timeout: 3000 });

  // Plugins behaves like a peer sidebar destination (no redundant Back to chat button).
  // Return to chat by clicking the session row in the sidebar.
  expect(app.shows("id:plugins-back-to-chat")).toBe(false);
  await app.press("label:Open session New session");
  await app.waitFor("id:composer-input", { timeout: 3000 });
});

test("switches directly to a persisted session in another project without flashing New session", async () => {
  const secondProjectPath = `${TEST_PROJECT_PATH}/src`;
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // Create and persist a session in project A (`nsp`) with a deterministic switch delay marker.
  await app.type("id:composer-input", "Verify delayed-switch cross-project restore");
  await app.press("id:send-button");
  await app.waitFor("text:Copy", { timeout: 5000 });

  // Rename the persisted session so it has a distinct label in the sidebar.
  await app.waitFor("id:active-session-menu", { timeout: 3000 });
  await app.press("id:active-session-menu");
  await app.waitFor("text:Rename session…", { timeout: 3000 });
  await app.press("text:Rename session…");
  await app.waitFor("id:rename-session-input", { timeout: 3000 });
  await app.type("id:rename-session-input", "Alpha Target Session");
  await app.press("id:rename-session-save");
  await app.waitFor("text:Alpha Target Session", { timeout: 3000 });

  // Add and switch to project B (`src`) so project A is no longer the active workspace.
  await app.press("id:add-project-btn");
  await app.waitFor("text:Enter path…", { timeout: 3000 });
  await app.press("text:Enter path…");
  await app.waitFor("id:workspace-path-input", { timeout: 3000 });
  await app.clear("id:workspace-path-input");
  await app.type("id:workspace-path-input", secondProjectPath);
  await app.press("role:button[Open]");
  await app.waitFor("text:Ready in src", { timeout: 5000 });
  await app.waitFor("text:Ready", { timeout: 5000 });

  // Click the persisted session in project A directly from project B.
  await app.waitFor("text:Alpha Target Session", { timeout: 3000 });
  await app.press("label:Open session Alpha Target Session");

  // During the in-flight cross-project switch, neither a transient Draft "New session" row
  // nor the empty "Ready in nsp" new-session screen should flash.
  await app.waitFor("text:Loading session…", { timeout: 3000 });
  expect(app.shows("text:New session")).toBe(false);
  expect(app.shows("text:Draft")).toBe(false);
  expect(app.shows("text:Ready in nsp")).toBe(false);
  expect(app.shows("text:Map this codebase")).toBe(false);

  // Once loaded, the target session transcript renders cleanly with no draft row.
  await app.waitFor("text:Verify delayed-switch cross-project restore", { timeout: 5000 });
  await app.waitFor("text:Ready", { timeout: 5000 });
  expect(app.shows("text:New session")).toBe(false);
  expect(app.shows("text:Draft")).toBe(false);
});

test("configures official Pi MCP servers inside fixed-size Settings MCP tab", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // Open Settings and switch to the MCP tab.
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("text:MCP", { timeout: 3000 });
  await app.press("text:MCP");
  await app.waitFor("text:No MCP servers configured", { timeout: 3000 });

  // Add a stdio MCP server via the form.
  await app.press("id:mcp-add-server-btn");
  await app.waitFor("id:mcp-form-name", { timeout: 3000 });
  await app.type("id:mcp-form-name", "filesystem");
  await app.type("id:mcp-form-command", "npx");
  await app.type("id:mcp-form-args", "-y @modelcontextprotocol/server-filesystem .");
  await app.press("id:mcp-form-save");

  await app.waitFor("id:mcp-server-filesystem", { timeout: 5000 });
  await app.waitFor("id:mcp-reload-pi-btn", { timeout: 3000 });

  // Import a streamable HTTP server via pasted mcpServers JSON.
  await app.press("id:mcp-import-json-btn");
  await app.waitFor("id:mcp-import-textarea", { timeout: 3000 });
  await app.type(
    "id:mcp-import-textarea",
    '{"mcpServers":{"docs":{"url":"https://example.com/mcp","exposure":"deferred"}}}',
  );
  await app.press("id:mcp-import-submit");
  await app.waitFor("id:mcp-server-docs", { timeout: 5000 });

  // Probe live status via `pi mcp list --json`.
  await app.press("id:mcp-check-status-btn");
  await app.waitFor("text:Checked 2 servers (2 connected).", { timeout: 5000 });
  await app.waitFor("text:3 tools", { timeout: 3000 });

  // Disable and remove the imported docs server.
  await app.press("id:mcp-toggle-docs");
  await app.waitFor("text:Disabled", { timeout: 3000 });
  await app.press("id:mcp-remove-docs");
  await app.waitFor("id:mcp-server-docs", { state: "gone", timeout: 5000 });
  await app.press("role:button[Done]");
});

test("supports composer slash command palette with /goal and dynamic Pi commands (without /mcp)", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // Typing `/` opens the slash command palette with workflow, dynamic Pi, and client commands — excluding /mcp.
  await app.type("id:composer-input", "/");
  await app.waitFor("id:slash-command-menu", { timeout: 3000 });
  expect(app.shows("id:slash-cmd-goal")).toBe(true);
  expect(app.shows("id:slash-cmd-fix-tests")).toBe(true);
  expect(app.shows("id:slash-cmd-skill:audit")).toBe(true);
  expect(app.shows("id:slash-cmd-compact")).toBe(true);
  expect(app.shows("id:slash-cmd-mcp")).toBe(false);

  // Narrow with `go`, select `/goal`, supply an objective, and verify Pi runs it cleanly.
  await app.type("id:composer-input", "go");
  await app.waitFor("id:slash-cmd-compact", { state: "gone", timeout: 3000 });
  await app.press("id:slash-cmd-goal");
  await app.waitFor("id:slash-command-menu", { state: "gone", timeout: 3000 });

  await app.type("id:composer-input", "Harden RPC config timeout");
  await app.press("id:send-button");
  await app.waitFor("text:/goal Harden RPC config timeout", { timeout: 3000 });
  await app.waitFor("text:Copy", { timeout: 5000 });

  // Client slash command `/settings` opens Settings directly.
  await app.type("id:composer-input", "/settings");
  await app.press("id:slash-cmd-settings");
  await app.waitFor("id:settings-tab-providers", { timeout: 3000 });
  await app.press("role:button[Done]");
});

test("renders inline interactive prompt for ask_user_question single-select and multi-select", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });
  await app.type("id:composer-input", "Run ask-demo questionnaire");
  await app.press("id:send-button");

  // Question 1: structured single-select rendered inline above composer with progress & descriptions.
  await app.waitFor("id:interactive-prompt-card", { timeout: 5000 });
  await app.waitFor("text:QUESTION 1 OF 2", { timeout: 3000 });
  await app.waitFor("text:Where should configuration be saved?", { timeout: 3000 });
  expect(app.shows("text:Global config")).toBe(true);
  expect(app.shows("text:Project local")).toBe(true);
  // Inline custom answer input replaces the raw "Type something." sentinel row.
  expect(app.shows("id:prompt-custom-input")).toBe(true);
  expect(app.shows("text:Type something.")).toBe(false);

  // Pick option 2 ("Project local").
  await app.press("id:prompt-option-2");

  // Question 2: multi-select rendered with real interactive checkboxes + optional custom note.
  await app.waitFor("text:QUESTION 2 OF 2", { timeout: 3000 });
  await app.waitFor("text:Which checks should run before finishing?", { timeout: 3000 });
  await app.press("id:prompt-multi-option-1");
  await app.press("id:prompt-multi-option-3");
  await app.waitFor("text:2 selected", { timeout: 3000 });
  await app.type("id:prompt-multi-custom-input", "lint too");
  await app.press("id:prompt-multi-submit");

  // Prompt card closes and Pi resumes with the user's exact structured selections.
  await app.waitFor("id:interactive-prompt-card", { state: "gone", timeout: 3000 });
  await app.waitFor("text:/Q2=1,3; lint too/", { timeout: 5000 });
  await app.waitFor("text:Copy", { timeout: 5000 });
});

test("manages cross-session Memory inside Bot (Global & Project index, topic notes, AGENTS.md, and Dreaming)", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // Memory is NOT exposed as a standalone Sidebar row; it lives inside Bot (and via /memory).
  expect(app.shows("id:sidebar-memory-btn")).toBe(false);
  expect(app.shows("id:sidebar-bot-btn")).toBe(true);
  await app.press("id:sidebar-bot-btn");
  await app.waitFor("id:bot-view", { timeout: 3000 });
  await app.press("id:bot-tab-memory");
  await app.waitFor("id:memory-view", { timeout: 3000 });

  // Switch to Global scope, insert starter template, and save MEMORY.md.
  await app.press("id:memory-scope-global");
  await app.waitFor("id:memory-insert-template-btn", { timeout: 3000 });
  await app.press("id:memory-insert-template-btn");
  await app.press("id:memory-save-index-btn");
  await app.waitFor("text:Saved MEMORY.md", { timeout: 3000 });

  // Switch to Notes tab, create a topic note, and verify it appears in the list.
  await app.press("id:memory-tab-notes");
  await app.press("id:memory-new-note-btn");
  await app.type("id:memory-note-title-input", "UI Design Rules");
  await app.type("id:memory-note-desc-input", "Eta square aesthetic with OS fonts");
  await app.type("id:memory-note-body-input", "Always use 0px radii and semantic theme tokens.");
  await app.press("id:memory-save-note-btn");
  await app.waitFor("id:memory-note-row-ui-design-rules", { timeout: 3000 });

  // Switch to Rules tab and save Global AGENTS.md.
  await app.press("id:memory-tab-rules");
  await app.type("id:memory-rules-input", "# Global Instructions\nKeep responses concise.");
  await app.press("id:memory-save-rules-btn");
  await app.waitFor("text:Saved AGENTS.md", { timeout: 3000 });

  // Run offline Dreaming consolidation and verify summary banner + consolidated note appear.
  await app.press("id:memory-dream-btn");
  await app.waitFor("id:memory-dream-result-banner", { timeout: 5000 });
  await app.waitFor("text:Dream consolidation complete", { timeout: 3000 });
  await app.press("id:memory-tab-notes");
  await app.waitFor("id:memory-note-row-dream-summary", { timeout: 3000 });

  // Bot behaves like a peer session (no Back overlay button, and project session rows are
  // not simultaneously focused while Bot is selected). Click the project session row in the
  // sidebar to switch back to chat, and verify `/bot`, `/memory`, and `/dream` appear in slash palette.
  expect(app.shows("id:bot-back-btn")).toBe(false);
  expect(app.shows("id:active-session-menu")).toBe(false);
  await app.press("label:Open session New session");
  await app.waitFor("id:composer-input", { timeout: 3000 });
  await app.type("id:composer-input", "/");
  await app.waitFor("id:slash-cmd-bot", { timeout: 3000 });
  expect(app.shows("id:slash-cmd-memory")).toBe(true);
  expect(app.shows("id:slash-cmd-dream")).toBe(true);
});

test("operates Always-On Bot timeline, built-in schedules, isolated Sleep-Runs, and timer_create tool", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 5000 });

  // 1. Trigger `timer_create` from a normal project session and confirm it syncs into the Bot.
  await app.type("id:composer-input", "Run schedule-demo reminder");
  await app.press("id:send-button");
  await app.waitFor("text:Copy", { timeout: 5000 });

  // 2. Open Always-On Bot -> Schedules and verify both built-in Dreaming and the agent's Self-set timer appear.
  await app.press("id:sidebar-bot-btn");
  await app.waitFor("id:bot-view", { timeout: 3000 });
  await app.press("id:bot-tab-schedules");
  await app.waitFor("id:bot-timer-row-builtin-nightly-dream", { timeout: 3000 });
  await app.waitFor("id:bot-timer-row-tmr-agent-ci-watch", { timeout: 3000 });
  expect(app.shows("text:Self-set")).toBe(true);

  // 3. Create a user schedule and execute it immediately as an isolated Sleep-Run.
  await app.press("id:bot-new-schedule-btn");
  await app.type("id:bot-schedule-name-input", "Morning Repo Briefing");
  await app.type("id:bot-schedule-prompt-input", "Summarize git status and pending tasks.");
  await app.press("id:bot-save-schedule-btn");
  await app.waitFor("text:Morning Repo Briefing", { timeout: 3000 });

  // Run the agent-created timer immediately via Run now.
  await app.press("id:bot-timer-run-tmr-agent-ci-watch");
  await app.waitFor("text:/Completed \"CI Watch Follow-up\"/", { timeout: 5000 });

  // 4. Verify Activity logs the Sleep-Run and Timeline renders the isolated report card.
  await app.press("id:bot-tab-activity");
  await app.waitFor("text:CI Watch Follow-up", { timeout: 3000 });

  await app.press("id:bot-tab-timeline");
  await app.waitFor("id:bot-report-card-scheduled_run", { timeout: 3000 });
  await app.waitFor("text:/All checks passed with zero blocking issues/", { timeout: 3000 });

  // 5. Send an interactive message directly inside the Bot Timeline (lazy PiClient wake-up)
  // and verify one-click Copy works on both scheduled report cards and interactive Bot replies.
  await app.type("id:bot-composer-input", "Check current status");
  await app.press("id:bot-send-btn");
  await app.waitFor("text:Check current status", { timeout: 3000 });
  await app.waitFor("text:/Applied edit|timeout|verified|Done/i", { timeout: 6000 });
  await app.press("id:bot-report-card-scheduled_run >> role:button[Copy]");
  await app.waitFor("id:bot-report-card-scheduled_run >> text:Copied", { timeout: 3000 });
  await app.press("role:button[Copy] >> nth=1");
  await app.waitFor("text:Copied", { timeout: 3000 });
});

test("configures mainstream API key providers, custom endpoints, Pi version updates, and core defaults in Settings", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // Open Settings -> General: inspect Pi version, run Pi update, refresh model catalog, and save core defaults.
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("id:settings-pi-version", { timeout: 4000 });
  await app.waitFor("text:v1.8.0", { timeout: 4000 });

  await app.press("id:settings-pi-update-btn");
  await app.waitFor("text:v1.10.0", { timeout: 5000 });
  await app.waitFor("id:runtime-feedback-banner", { timeout: 4000 });

  await app.press("id:settings-pi-refresh-models-btn");
  await app.waitFor("text:/Refreshed Pi model catalogs/", { timeout: 4000 });

  await app.press("id:settings-compaction-toggle");
  await app.type("id:settings-http-proxy", "http://127.0.0.1:7890");
  await app.press("id:settings-save-core-btn");
  await app.waitFor("text:/Saved Pi preferences/", { timeout: 4000 });

  // Switch to Providers tab -> configure DeepSeek API key.
  await app.press("id:settings-tab-providers");
  await app.waitFor("id:providers-settings-panel", { timeout: 3000 });
  await app.waitFor("id:provider-row-anthropic", { timeout: 3000 });
  await app.waitFor("id:provider-row-deepseek", { timeout: 3000 });

  await app.type("id:providers-filter-input", "deepseek");
  await app.press("id:provider-edit-deepseek");
  await app.waitFor("id:provider-builtin-form", { timeout: 3000 });
  await app.type("id:provider-form-key", "sk-deepseek-demo-9999");
  await app.press("id:provider-form-save");
  await app.waitFor("text:/Saved credentials for deepseek/", { timeout: 4000 });
  await app.waitFor("text:/sk-d••••9999/", { timeout: 4000 });

  // Clear filter and add a custom OpenAI-compatible endpoint.
  await app.clear("id:providers-filter-input");
  await app.press("id:providers-add-custom-btn");
  await app.waitFor("id:provider-custom-form", { timeout: 3000 });
  await app.type("id:custom-provider-id", "ollama-local");
  await app.type("id:custom-provider-name", "Ollama Local");
  await app.type("id:custom-provider-url", "http://127.0.0.1:11434/v1");
  await app.type("id:custom-provider-models", "qwen2.5-coder:32b, deepseek-r1:14b");
  await app.press("id:custom-provider-save");
  await app.waitFor("id:provider-row-ollama-local", { timeout: 4000 });
  await app.waitFor("text:Ollama Local", { timeout: 3000 });

  // Remove the custom endpoint cleanly.
  await app.press("id:provider-remove-ollama-local");
  await app.waitFor("id:provider-row-ollama-local", { state: "gone", timeout: 4000 });

  await app.press("role:button[Done]");
});

test("consolidates session-scoped Artifacts into the unified right panel and hides the tab until produced", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // 1. Standalone TopBar Artifacts & New Session buttons are removed; only unified right-panel toggle exists.
  await app.waitFor("id:topbar-artifacts-btn", { state: "gone", timeout: 2000 });
  await app.waitFor("id:topbar-new-session", { state: "gone", timeout: 2000 });
  await app.waitFor("id:topbar-inspector-btn", { timeout: 3000 });

  // Opening right panel in a fresh session with 0 artifacts shows Files & Changes, NOT Artifacts tab.
  await app.press("id:topbar-inspector-btn");
  await app.waitFor("id:right-sidebar", { timeout: 4000 });
  await app.waitFor("id:inspector-tab-files", { timeout: 3000 });
  await app.waitFor("id:inspector-tab-changes", { timeout: 3000 });
  await app.waitFor("id:inspector-tab-artifacts", { state: "gone", timeout: 1500 });
  await app.press("id:inspector-close-btn");

  // 2. Publish HTML v1, HTML v2, and PDF inside Session 1 -> inline deliverable cards appear in chat
  // without hijacking the closed panel open.
  await app.type("id:composer-input", "Build artifact-demo dashboard");
  await app.press("id:send-button");
  await app.waitFor("id:inline-artifact-card-latency-dashboard-v1", { timeout: 5000 });

  await app.type("id:composer-input", "Refine artifact-demo dashboard");
  await app.press("id:send-button");
  await app.waitFor("id:inline-artifact-card-latency-dashboard-v2", { timeout: 5000 });

  await app.type("id:composer-input", "Generate artifact-pdf-demo report");
  await app.press("id:send-button");
  await app.waitFor("id:inline-artifact-card-architecture-brief-v1", { timeout: 5000 });

  // 3. Opening unified right panel now displays Artifacts (2) tab alongside Files & Changes.
  await app.press("id:topbar-inspector-btn");
  await app.waitFor("id:inspector-tab-artifacts", { timeout: 4000 });
  await app.waitFor("text:Artifacts (2)", { timeout: 4000 });
  await app.press("id:inspector-tab-artifacts");
  await app.waitFor("id:artifacts-panel", { timeout: 4000 });
  await app.waitFor("id:artifacts-list", { timeout: 3000 });
  await app.waitFor("id:artifact-row-latency-dashboard", { timeout: 3000 });
  await app.waitFor("id:artifact-row-architecture-brief", { timeout: 3000 });
  await app.waitFor("id:artifacts-filter-pdf", { state: "gone", timeout: 1000 });
  await app.waitFor("id:artifacts-scope-all", { state: "gone", timeout: 1000 });

  // 4. Select an item from the list to inspect preview, version selector, code view, and back to list.
  await app.press("id:artifact-row-latency-dashboard");
  await app.waitFor("id:artifacts-preview-title", { timeout: 4000 });
  await app.waitFor("id:artifacts-version-select", { timeout: 4000 });
  await app.press("id:artifacts-mode-code");
  await app.waitFor("id:artifacts-code-preview", { timeout: 3000 });
  await app.waitFor("text:/12ms/", { timeout: 3000 });
  await app.press("id:artifacts-mode-preview");

  // Back to list -> select PDF artifact.
  await app.press("id:artifacts-back-btn");
  await app.waitFor("id:artifact-row-architecture-brief", { timeout: 3000 });
  await app.press("id:artifact-row-architecture-brief");
  await app.waitFor("text:/architecture-brief\\.pdf/", { timeout: 4000 });

  // Clicking the Artifacts tab again returns cleanly to the flat list.
  await app.press("id:inspector-tab-artifacts");
  await app.waitFor("id:artifacts-list", { timeout: 3000 });

  // 5. Start a New Session (Session 2) from the left sidebar: Artifacts tab disappears & right panel falls back to Files.
  await app.press("id:new-session-nsp");
  await app.waitFor("id:inspector-tab-artifacts", { state: "gone", timeout: 4000 });
  await app.waitFor("id:files-tab-pane", { timeout: 3000 });

  // 6. Publish in Session 2 with the SAME slug -> isolated from Session 1 (only 1 item visible in Session 2).
  await app.type("id:composer-input", "Build artifact-demo dashboard in session two");
  await app.press("id:send-button");
  await app.waitFor("text:Artifacts (1)", { timeout: 5000 });
  await app.press("id:inspector-tab-artifacts");
  await app.waitFor("id:artifacts-list", { timeout: 3000 });
  await app.waitFor("text:Latency Dashboard", { timeout: 3000 });
  await app.waitFor("id:artifact-row-architecture-brief", { state: "gone", timeout: 2000 });

  // 7. Switch back to Session 1 in the sidebar -> Session 1's Artifacts (2) tab returns cleanly.
  await app.press("text:Build artifact-demo dashboard");
  await app.waitFor("text:Artifacts (2)", { timeout: 5000 });
});

test("browses read-only workspace Files (tree, search, code find, markdown) and Changes tab in unified right panel", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // 1. Open unified right panel via TopBar toggle -> lands on Files tree.
  await app.press("id:topbar-inspector-btn");
  await app.waitFor("id:right-sidebar", { timeout: 4000 });
  await app.waitFor("id:files-tab-pane", { timeout: 3000 });
  await app.waitFor("id:file-dir-src", { timeout: 5000 });
  await app.waitFor("id:file-row-theme.json", { timeout: 4000 });

  // 2. Open a JSON code file -> read-only syntax-highlighted Editor + in-file Find bar.
  await app.press("id:file-row-theme.json");
  await app.waitFor("id:files-preview-path", { timeout: 4000 });
  await app.waitFor("id:files-code-editor", { timeout: 4000 });
  await app.press("id:files-find-btn");
  await app.waitFor("id:files-find-input", { timeout: 3000 });
  await app.type("id:files-find-input", "radius");
  await app.waitFor("id:files-find-count", { timeout: 3000 });

  // 3. Back to tree -> search for DESIGN.md -> native Markdown preview + Preview/Code switch.
  await app.press("id:files-back-btn");
  await app.waitFor("id:files-search-input", { timeout: 3000 });
  await app.type("id:files-search-input", "DESIGN.md");
  await app.waitFor("id:file-search-row-DESIGN.md", { timeout: 5000 });
  await app.press("id:file-search-row-DESIGN.md");
  await app.waitFor("id:files-markdown-preview", { timeout: 4000 });
  await app.press("id:files-mode-code");
  await app.waitFor("id:files-code-editor", { timeout: 4000 });
  await app.press("id:files-back-btn");

  // 4. Switch to Changes tab and verify slash command /changes works cleanly.
  await app.press("id:inspector-tab-changes");
  await app.waitFor("id:changes-tab-pane", { timeout: 4000 });
  await app.press("id:inspector-close-btn");
  await app.waitFor("id:right-sidebar", { state: "gone", timeout: 3000 });

  await app.type("id:composer-input", "/files");
  await app.press("id:send-button");
  await app.waitFor("id:files-tab-pane", { timeout: 4000 });
});

test("supports session Undo, Redo, and per-turn Fork on user prompts and AI replies", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // TopBar never shows session-level Fork or New Session buttons; empty session has no Undo yet.
  await app.waitFor("id:topbar-undo-btn", { state: "gone", timeout: 2000 });
  await app.waitFor("id:topbar-fork-btn", { state: "gone", timeout: 2000 });
  await app.waitFor("id:topbar-new-session", { state: "gone", timeout: 2000 });

  // 1. Send Turn 1 and Turn 2 -> per-turn Fork buttons appear under both user inputs and AI replies.
  await app.type("id:composer-input", "First architecture question");
  await app.press("id:send-button");
  await app.waitFor("id:topbar-undo-btn", { timeout: 5000 });
  await app.waitFor("id:assistant-fork-1", { timeout: 5000 });
  await app.waitFor("id:topbar-fork-btn", { state: "gone", timeout: 1500 });

  await app.type("id:composer-input", "Second follow-up question");
  await app.press("id:send-button");
  await app.waitFor("text:Second follow-up question", { timeout: 5000 });
  await app.waitFor("id:assistant-fork-2", { timeout: 5000 });

  // 2. Click TopBar Undo -> Turn 2 rewinds, prompt text restores into composer, and Redo button appears.
  await app.press("id:topbar-undo-btn");
  await app.waitFor("id:topbar-redo-btn", { timeout: 4000 });
  await app.waitFor("text:First architecture question", { timeout: 3000 });

  // 3. Click TopBar Redo -> Turn 2 is restored and Redo button disappears.
  await app.press("id:topbar-redo-btn");
  await app.waitFor("id:topbar-redo-btn", { state: "gone", timeout: 4000 });
  await app.waitFor("text:Second follow-up question", { timeout: 4000 });
  await app.waitFor("id:assistant-fork-2", { timeout: 4000 });

  // 4. Fork directly from Turn 1's AI reply -> creates a linked session keeping Turn 1 (dropping Turn 2) with clean composer.
  await app.press("id:assistant-fork-1");
  await app.waitFor("text:Second follow-up question", { state: "gone", timeout: 5000 });
  await app.waitFor("text:First architecture question", { timeout: 4000 });
  await app.waitFor("id:assistant-fork-1", { timeout: 4000 });

  // 5. Fork from the latest AI reply (Turn 1) -> clones at tip into another linked session.
  await app.press("id:assistant-fork-1");
  await app.waitFor("text:First architecture question", { timeout: 4000 });

  // 6. Test /undo slash command -> rewinds Turn 1 cleanly back to empty state and shows Redo.
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "/undo");
  await app.press("id:send-button");
  await app.waitFor("id:topbar-redo-btn", { timeout: 4000 });
  await app.waitFor("text:Ready in nsp", { timeout: 4000 });

  // 7. Test /redo slash command -> restores Turn 1 cleanly.
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "/redo");
  await app.press("id:send-button");
  await app.waitFor("id:topbar-redo-btn", { state: "gone", timeout: 4000 });
  await app.waitFor("text:First architecture question", { timeout: 4000 });
});

test("dispatches a background project session from Bot without stealing focus, shows it in sidebar, and opens its persisted transcript", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // Open Always-On Bot and dispatch a background task into `nsp`.
  await app.press("id:sidebar-bot-btn");
  await app.waitFor("id:bot-view", { timeout: 3000 });

  await app.type("id:bot-composer-input", "Run dispatch-demo background audit");
  await app.press("id:bot-send-btn");
  await app.waitFor("text:/Dispatched Background RPC Audit/", { timeout: 5000 });

  // Foreground stays on Always-On Bot (never auto-switched!), while the dispatched session
  // appears immediately in the left sidebar under `nsp`.
  expect(app.shows("id:bot-view")).toBe(true);
  await app.waitFor("text:Background RPC Audit", { timeout: 5000 });

  // Wait for the detached background dispatch runner to finish and persist its messages.
  await app.waitFor("text:/Running in background/i", { state: "gone", timeout: 6000 });

  // User manually clicks the dispatched session in the sidebar -> opens its persisted conversation.
  await app.press("text:Background RPC Audit");
  await app.waitFor("id:bot-view", { state: "gone", timeout: 4000 });
  await app.waitFor("text:/Background task completed in nsp/", { timeout: 5000 });
});

test("manages external .agents/skills and built-in skills inside Plugins -> Skills (create, edit, toggle, use, remove)", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // 1. Open Skills workbench directly via /skills client slash command.
  await app.type("id:composer-input", "/skills");
  await app.press("id:slash-cmd-skills");
  await app.waitFor("id:skills-panel", { timeout: 4000 });

  // Built-in NSP skills appear automatically and are inspectable.
  await app.waitFor("id:skill-row-nsp-mcp", { timeout: 4000 });
  await app.waitFor("id:skill-row-nsp-sessions", { timeout: 4000 });

  // 2. Create a new external skill into ~/.agents/skills (default target).
  await app.press("id:skills-new-btn");
  await app.waitFor("id:skills-create-form", { timeout: 3000 });
  await app.type("id:skills-create-name", "release-guard");
  await app.type("id:skills-create-description", "Checklist before tagging a production release.");
  await app.type("id:skills-create-body", "# Release Guard\n\nVerify changelog and smoke checks.");
  await app.press("id:skills-create-submit");

  await app.waitFor("id:skill-row-release-guard", { timeout: 4000 });
  await app.waitFor("id:skills-reload-pi-btn", { timeout: 3000 });

  // 3. Filter strictly by `.agents/skills` -> release-guard stays visible, built-in hides.
  await app.press("id:skills-filter-agents");
  await app.waitFor("id:skill-row-release-guard", { timeout: 3000 });
  await app.waitFor("id:skill-row-nsp-mcp", { state: "gone", timeout: 3000 });

  // 4. Edit SKILL.md inline and save cleanly.
  await app.press("id:skills-mode-edit");
  await app.waitFor("id:skills-edit-textarea", { timeout: 3000 });
  await app.type("id:skills-edit-textarea", "\n- Confirm rollback plan.");
  await app.press("id:skills-save-btn");
  await app.waitFor("text:/Saved skill \"release-guard\"/", { timeout: 4000 });
  await app.waitFor("text:/Confirm rollback plan/", { timeout: 3000 });

  // 5. Disable & re-enable non-destructively via Pi settings.json exclusion.
  await app.press("id:skills-toggle-enabled-btn");
  await app.waitFor("text:/Disabled skill \"release-guard\"/", { timeout: 4000 });
  await app.press("id:skills-toggle-enabled-btn");
  await app.waitFor("text:/Enabled skill \"release-guard\"/", { timeout: 4000 });

  // 6. Click `Use /skill:release-guard` -> returns to chat composer with command ready.
  await app.press("id:skills-use-btn");
  await app.waitFor("id:composer-input", { timeout: 3000 });

  // 7. Re-open Skills tab and remove the skill cleanly.
  await app.press("id:sidebar-plugins-btn");
  await app.waitFor("id:plugins-tab-skills", { timeout: 3000 });
  await app.press("id:plugins-tab-skills");
  await app.waitFor("id:skill-row-release-guard", { timeout: 4000 });
  await app.press("id:skill-row-release-guard");
  await app.waitFor("id:skills-remove-btn", { timeout: 3000 });
  await app.press("id:skills-remove-btn");
  await app.waitFor("id:skill-row-release-guard", { state: "gone", timeout: 4000 });
});

test("switches UI language live between System, Chinese (中文), and English and persists across restarts", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // 1. Open Settings -> General: System language is selected by default with detected hint.
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("id:settings-lang-system", { timeout: 3000 });
  await app.waitFor("id:settings-lang-detected", { timeout: 3000 });
  await app.waitFor("text:Settings", { timeout: 2000 });

  // 2. Switch to Simplified Chinese (中文) -> Settings, Sidebar, Bot, and Skills update immediately.
  await app.press("id:settings-lang-zh");
  await app.waitFor("text:设置", { timeout: 3000 });
  await app.waitFor("text:通用", { timeout: 3000 });
  await app.waitFor("text:语言", { timeout: 3000 });
  await app.waitFor("text:完成", { timeout: 3000 });
  await app.waitFor("id:settings-lang-detected", { state: "gone", timeout: 3000 });

  // Close Settings and verify Sidebar & Chat translated live.
  await app.press("text:完成");
  await app.waitFor("text:插件", { timeout: 3000 });
  await app.waitFor("text:就绪", { timeout: 3000 });
  await app.waitFor("text:发送", { timeout: 3000 });

  // Check Bot view & Plugins/Skills in Chinese.
  await app.press("id:sidebar-bot-btn");
  await app.waitFor("text:时间线", { timeout: 3000 });
  await app.waitFor("text:立即整理记忆", { timeout: 3000 });

  await app.press("id:sidebar-plugins-btn");
  await app.waitFor("id:plugins-tab-skills", { timeout: 3000 });
  await app.press("id:plugins-tab-skills");
  await app.waitFor("text:新建技能", { timeout: 3000 });

  // 3. Switch back to explicit English -> immediately restores English across the UI.
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("id:settings-lang-en", { timeout: 3000 });
  await app.press("id:settings-lang-en");
  await app.waitFor("text:Settings", { timeout: 3000 });
  await app.waitFor("text:General", { timeout: 3000 });
  await app.waitFor("text:Done", { timeout: 3000 });

  // 4. Switch back to System -> detected locale hint reappears.
  await app.press("id:settings-lang-system");
  await app.waitFor("id:settings-lang-detected", { timeout: 3000 });
  await app.press("text:Done");

  // 5. Booting a fresh window with persisted "zh" starts directly in Chinese.
  const zhApp = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: {
      ...SEEDED_STORAGE,
      "nsp.locale.v1": "zh",
    },
  });
  await zhApp.waitFor("text:就绪", { timeout: 6000 });
  await zhApp.waitFor("text:发送", { timeout: 3000 });
  await zhApp.waitFor("text:插件", { timeout: 3000 });
});

test("enables Mobile Sync Server in Settings, generates QR & pairing link, and syncs live with Mobile app", async () => {
  const { parsePairingInput } = await import("./src/sync/protocol");

  const desktop = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    network: "live",
    storage: SEEDED_STORAGE,
  });

  await desktop.waitFor("text:Ready", { timeout: 6000 });

  // 1. Open Settings -> Mobile tab, bind localhost:17429, enable Sync Server
  await desktop.press("id:sidebar-settings-btn");
  await desktop.waitFor("id:settings-tab-sync", { timeout: 3000 });
  await desktop.press("id:settings-tab-sync");
  await desktop.waitFor("id:settings-sync-panel", { timeout: 3000 });

  await desktop.clear("id:sync-port-input");
  await desktop.type("id:sync-port-input", "17429");
  await desktop.press("text:Localhost");
  await desktop.press("id:sync-save-config-btn");

  await desktop.press("id:sync-toggle-btn");
  await desktop.waitFor("id:sync-qr-code", { timeout: 4000 });
  await desktop.waitFor("text:Sync server running", { timeout: 4000 });

  // 2. Copy pairing link (`nsp://connect?...`) and verify payload
  await desktop.press("id:sync-copy-pair-link-btn");
  const pairingText = desktop.clipboard() ?? "";
  expect(pairingText.startsWith("nsp://connect?")).toBe(true);

  const parsed = parsePairingInput(pairingText);
  expect(parsed).not.toBeNull();
  expect(parsed!.token.length).toBeGreaterThanOrEqual(16);

  // 3. Boot our real Mobile client (`mobile/App.tsx`) paired to Desktop's live Sync Server!
  const mobile = await open("./mobile/App.tsx", {
    platform: "ios",
    width: 393,
    height: 852,
    network: "live",
    safeArea: { top: 54, bottom: 34, left: 0, right: 0 },
    storage: {
      "nsp.mobile.hosts.v1": JSON.stringify([
        {
          id: "host-desktop-live",
          name: "Desktop Mac",
          url: "http://127.0.0.1:17429",
          fallbackUrls: [],
          token: parsed!.token,
          lastConnectedMs: null,
          lastHostOs: null,
        },
      ]),
      "nsp.mobile.activeHost.v1": "host-desktop-live",
    },
  });

  // Mobile connects over real WebSocket -> Desktop Settings shows connected iPhone device live!
  await desktop.waitFor("text:1 connected", { timeout: 5000 });
  await desktop.waitFor("text:iPhone", { timeout: 3000 });

  // Mobile Sessions tab displays Desktop's live `nsp` project & active session
  await mobile.waitFor("text:Active on Desktop", { timeout: 5000 });
  await mobile.waitFor("text:nsp", { timeout: 3000 });

  // Close Desktop Settings so chat transcript is visible on Desktop
  await desktop.press("text:Done");

  // Open the active session on Mobile and send a prompt -> runs on Desktop Pi & syncs live!
  await mobile.press("text:Active on Desktop");
  await mobile.waitFor("id:mobile-chat-view", { timeout: 3000 });
  await mobile.type("id:mobile-chat-composer-input", "Hello from iPhone over live Sync");
  await mobile.press("id:mobile-chat-send-btn");

  // BOTH Desktop and Mobile immediately show the prompt and streamed Pi reply!
  await desktop.waitFor("text:Hello from iPhone over live Sync", { timeout: 5000 });
  await desktop.waitFor(
    "text:I inspected the workspace and updated src/config.ts for Hello from iPhone over live Sync.",
    { timeout: 5000 },
  );
  await mobile.waitFor(
    "text:I inspected the workspace and updated src/config.ts for Hello from iPhone over live Sync.",
    { timeout: 5000 },
  );

  // Cleanly dispose Mobile and stop Desktop Sync Server
  mobile.dispose();
  await desktop.press("id:sidebar-settings-btn");
  await desktop.press("id:settings-tab-sync");
  await desktop.press("id:sync-toggle-btn");
  await desktop.waitFor("text:Sync server off", { timeout: 3000 });
});

test("configures Menu Bar tray, Desktop notifications, and DingTalk HMAC push in Settings -> Alerts", async () => {
  const pushHits: Array<{ url: string; body: string }> = [];

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
    network: {
      "POST https://oapi.dingtalk.com/robot/send*": (req) => {
        pushHits.push({ url: req.url, body: req.body ?? "" });
        return {
          status: 200,
          body: { errcode: 0, errmsg: "ok" },
        };
      },
    },
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // Open Settings -> Alerts tab
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("id:settings-tab-alerts", { timeout: 3000 });
  await app.press("id:settings-tab-alerts");
  await app.waitFor("id:settings-alerts-panel", { timeout: 3000 });

  // Toggle Menu Bar resident setting off & back on
  await app.press("id:alerts-tray-toggle-btn");
  await app.waitFor("text:Off", { timeout: 2000 });
  await app.press("id:alerts-tray-toggle-btn");
  await app.waitFor("text:Enabled", { timeout: 2000 });

  // Configure DingTalk Webhook + HMAC signing secret and send a live test push
  await app.press("id:alerts-push-kind-dingtalk");
  await app.type("id:alerts-push-url-input", "https://oapi.dingtalk.com/robot/send?access_token=tok123");
  await app.type("id:alerts-push-secret-input", "SECtestsecret999");
  await app.press("id:alerts-save-push-btn");
  await app.press("id:alerts-push-toggle-btn");

  await app.press("id:alerts-send-test-btn");
  await app.waitFor("id:alerts-feedback-banner", { timeout: 4000 });
  expect(pushHits.length).toBeGreaterThanOrEqual(1);
  expect(pushHits[0].url).toContain("timestamp=");
  expect(pushHits[0].url).toContain("sign=");
  expect(pushHits[0].body).toContain("NSP Test Alert");
});

test("pins parallel Active Tasks (Needs input / Running) at top of Sidebar and jumps on click", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // Trigger an interactive ask_user_question turn -> Active Tasks strip pins Needs Input
  await app.type("id:composer-input", "ask-demo");
  await app.press("id:send-button");
  await app.waitFor("id:sidebar-active-tasks", { timeout: 4000 });
  await app.waitFor("id:sidebar-active-task-needs_input", { timeout: 4000 });

  // Switch away to Bot view, then click the pinned Needs Input task -> jumps right back to Chat!
  await app.press("id:sidebar-bot-btn");
  await app.waitFor("id:bot-view", { timeout: 3000 });
  await app.press("id:sidebar-active-task-needs_input");
  await app.waitFor("id:interactive-prompt-card", { timeout: 3000 });

  // Answer the two demo questions -> Active Tasks strip disappears cleanly once idle
  await app.press("id:prompt-option-1");
  await app.waitFor("text:QUESTION 2 OF 2", { timeout: 4000 });
  await app.press("id:prompt-multi-option-1");
  await app.press("id:prompt-multi-submit");
  await app.waitFor("id:sidebar-active-tasks", { state: "gone", timeout: 5000 });
});

test("attaches PNG image via picker in Composer, sends ImageContent to Pi RPC, and renders thumbnail in transcript", async () => {
  // Minimal valid 1x1 PNG bytes
  const tinyPng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
    0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
    0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  app.onPick(() => [{ name: "bug-shot.png", type: "image/png", data: tinyPng }]);

  await app.press("id:composer-attach-image-btn");
  await app.waitFor("id:composer-image-strip", { timeout: 3000 });
  await app.waitFor("text:bug-shot.png", { timeout: 3000 });

  await app.type("id:composer-input", "Inspect this layout screenshot");
  await app.press("id:send-button");

  // Attachment strip clears, user bubble renders thumbnail, and Pi receives ImageContent!
  await app.waitFor("id:composer-image-strip", { state: "gone", timeout: 3000 });
  await app.waitFor("id:user-message-images", { timeout: 4000 });
  await app.waitFor("text:/Inspected 1 attached image\\(s\\) \\(image\\/png\\)/", { timeout: 5000 });
});

test("reopens macOS main window from Dock both when hidden to tray and when closed", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1180,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  // 1. Default keepRunningInTray=true: closing hides window, Dock reopen restores it.
  await app.window("main").pressClose();
  expect(app.quit()).toBe(false);
  expect(app.window("main").state()?.visible).toBe(false);

  await app.reopen();
  expect(app.window("main").state()?.visible).toBe(true);
  await app.waitFor("id:composer-input", { timeout: 3000 });

  // 2. keepRunningInTray=false: closing closes the window while app stays in macOS Dock;
  //    clicking Dock (app.reopen) must recreate and focus the main window with state intact.
  await app.press("id:sidebar-settings-btn");
  await app.waitFor("id:settings-tab-alerts", { timeout: 3000 });
  await app.press("id:settings-tab-alerts");
  await app.waitFor("id:alerts-tray-toggle-btn", { timeout: 3000 });
  await app.press("id:alerts-tray-toggle-btn");
  await app.waitFor("text:Off", { timeout: 2000 });
  await app.press("role:button[Done]");

  await app.window("main").pressClose();
  expect(app.quit()).toBe(false);
  expect(app.window("main").state()).toBeNull();

  await app.reopen();
  expect(app.window("main").state()).not.toBeNull();
  expect(app.window("main").state()?.visible).toBe(true);
  await app.waitFor("id:composer-input", { timeout: 4000 });
  await app.waitFor("text:Ready", { timeout: 4000 });
});

test("keeps live streaming updates inside main chat while TopBar shows coarse status and Sidebar/Composer stay static", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1220,
    height: 780,
    storage: SEEDED_STORAGE,
  });

  await app.waitFor("text:Ready", { timeout: 6000 });

  await app.type("id:composer-input", "Run slow streaming status check");
  await app.press("id:send-button");

  // TopBar shows coarse "In progress" status; main viewport shows live activity;
  // Composer telemetry stays "Ready" and Sidebar stays quiet while viewing Chat.
  await app.waitFor("id:topbar-status", { timeout: 4000 });
  await app.waitFor("text:In progress", { timeout: 4000 });
  await app.waitFor("text:/Running bash…|Running edit…|Responding…/", { timeout: 4000 });
  expect(app.shows("id:sidebar-active-tasks")).toBe(false);
  expect(app.shows("text:Ready")).toBe(true);

  // Switching away to Bot pins the background running session in Sidebar Active with coarse status.
  await app.press("id:sidebar-bot-btn");
  await app.waitFor("id:bot-view", { timeout: 3000 });
  await app.waitFor("id:sidebar-active-tasks", { timeout: 3000 });
  await app.waitFor("id:sidebar-active-task-running", { timeout: 3000 });

  // Clicking the pinned task jumps back to Chat and hides the foreground Active card.
  await app.press("id:sidebar-active-task-running");
  await app.waitFor("id:topbar-status", { timeout: 3000 });
  await app.waitFor("id:sidebar-active-tasks", { state: "gone", timeout: 3000 });

  // Abort cleanly -> TopBar coarse status disappears once settled.
  await app.press("id:stop-button");
  await app.waitFor("id:topbar-status", { state: "gone", timeout: 4000 });
});
