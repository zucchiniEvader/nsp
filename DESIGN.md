# NSP Design System & Interaction Specification

## 1. Visual Thesis — Warm Craft

NSP is a native desktop client for the Pi coding agent (`pi --mode rpc`). It pairs crisp,
high-density desktop clarity and *AKR DWG SC NFM* typography (Cascadia Code Latin + Alibaba
PuHuiTi CJK) with warm stone/linen surfaces and restrained concentric curvature (`4–14px` radii).
Hairline warm borders, gentle surface elevation (`surface-elevated` on warm paper canvas), inset
rounded navigation rows, and circular status dots replace stark 0px grid lines. Color remains
purposeful and carries state only (blue working, green done, amber warning, red error); the one
filled control is the warm ink primary button.

### Target Platforms
- **macOS (Primary)**, **Windows**, **Linux** (desktop family).
- Pointer + keyboard first: 60ms linear hover washes, no press scaling, visible keyboard focus
  rings, native application menu bar, `keymap` shortcuts, and a hidden title bar (`40pt`) with
  traffic lights at `controlsOffset: { x: 14, y: 13 }`.

## 2. Tokens (`theme.json`)

All colors come from `theme.json` semantic tokens (no raw hex or palette classes in UI code).
The values define NSP's warm stone & linen palette.

- **Face**: `font-sans` and `font-mono` are both *AKR DWG SC NFM* (Cascadia Code Latin and
  Alibaba PuHuiTi CJK, `assets/fonts/`, imported in `App.tsx`). Regular (400) and Bold (600/700)
  ship; no other weights are used, so `font-medium` is not used.
- **Surfaces**: `background` is warm alabaster / deep espresso charcoal (`#faf9f6` / `#171614`);
  `card` / `popover` / `surface-elevated` lift gently above the canvas (`#ffffff` / `#211f1c`);
  `sidebar` and `surface-subtle` sit on warm linen / dark walnut (`#f4f2ed` / `#131210`);
  `accent` / `sidebar-accent` / `muted` provide soft warm stone washes (`#eae6df` / `#272420`).
- **Lines**: `border` is a soft warm hairline (`#e6e2da` / `#2e2b26`); `border-strong` / `input`
  frames controls and popovers; `ring` highlights focused inputs without harsh high-contrast slaps.
- **Text**: warm ink `foreground` (`#1f1d1a` / `#f3efea`), `muted-foreground`, `subtle-foreground`.
- **Primary**: warm espresso ink fill (`#2b2622` light, `#efeae2` dark). Secondary and outline
  buttons are elevated canvas with the strong warm line; danger is a plain button with red text,
  never a red fill.
- **Status**: organic, eye-friendly `info`, `success`, `warning`, `destructive`, each with a
  `-soft` fill; diff tokens `diff-add-*`, `diff-del-*`; warm `scrim` for dialog backdrops; `ring`
  for keyboard focus.
- **Radii (concentric scale)**: `radius-xs: 4px` (inline code, checkboxes, tiny chips),
  `radius-sm: 6px` (`xs`/`sm` buttons, badges, menu/select/segmented items, Pi badge),
  `radius-md: 8px` (`md`/`lg` buttons, inputs, search fields, segmented tracks, sidebar rows,
  code blocks, banners), `radius-lg: 10px` (popovers, menus, cards, disclosures, starter lists),
  `radius-xl: 14px` (dialogs, composer, user message bubbles, interactive prompt dock),
  `radius-full: 9999px` (circular `LiveDot` indicators, `ProgressBar`, floating pills).

## 3. Type

| Role | Size / line | Use |
|---|---|---|
| Caption | 10 / 14, uppercase, +0.08em (`CAPTION_STYLE`) | section headers, timestamps, model and token stamps, card labels |
| Small | `text-xs` 12 / 16 | rows, controls, secondary text |
| Body | `text-sm` 14 / 22 | messages, composer, row titles |
| Subtitle | `text-base` 16 | workspace name, dialog titles |
| Title | `text-xl` 20 | empty-state heading |

## 4. Layout

1. **Two panes (`ResizablePanelGroup`)** split by a 1px rule:
   - **Sidebar** (`272pt`, `232–380pt`, `⌘B` / `Ctrl+B`): pure navigation — 40pt title row (`N S P`),
     a permanently visible top search input (`⌘K`), a top-level **Always-On `Bot`** entry (`⇧⌘A`,
     live running/armed 6pt status square + Outbox unread count), a `PROJECTS` header with `+`
     add-project menu (`⌘O` / path dialog), a full-height collapsible **Projects + Sessions** tree
     listing strictly projects explicitly added in NSP (no automatic scanning of unrelated Pi
     working directories) where project rows align chevrons on the leading spine and session titles
     share the exact vertical spine below their project name (with a 6pt live square mark in the
     active session's gutter, right-click `ContextMenu`, and active-row actions for rename/delete),
     and two 40pt footer rows: `Plugins` (`⇧⌘P` / installed count, switching the main pane to the Pi
     Package Catalog) and `Settings` (`⌘,` / `Ctrl+,`, opening a fixed-size `640×520` Settings dialog
     with `General`, official built-in Pi `MCP` configuration backed by `~/.pi/agent/mcp.json` and
     `.pi/mcp.json`, and `Keyboard shortcuts`).
   - **Conversation / Bot / Plugins (`flex-1`)**: switches cleanly between the active project chat
     (40pt quiet top bar, transcript, composer), the single **Always-On Bot** workbench (`Timeline`
     continuous conversation & proactive isolated Scheduled Run / Dream report cards, `Schedules`
     built-in host timers shared with Pi via `timer_*` tools, `Activity` Sleep-Run Event Inbox audit
     log, and `Memory` cross-project `MEMORY.md` / `Notes` / `AGENTS.md` + offline Dreaming), and
     the Pi Plugins marketplace (40pt top bar, `Catalog / Installed / Custom` tabs, `Global / Project`
     scope selector, search & sort bar, hairline package rows).
2. **Reading column** `max-w-[800px] w-full mx-auto px-6`: messages, cards and composer share
   both edges. Messages are 40pt apart.
3. **Messages**: the user's is a square outlined box on the right with a caption timestamp under
   it; Pi's has a name row (ink π mark, **Pi**), an intermediate steps disclosure grouping thinking,
   pre-tool notes, and tool calls (expanded automatically while streaming, then auto-collapsed to
   one summary row once the turn settles so the final Markdown result takes center stage — expandable
   on click to inspect thinking and tool diffs), unboxed prose, and a caption foot (model, tokens,
   Copy).
4. **Interactive Prompt Dock & Composer**: whenever Pi or an extension tool (such as
   `ask_user_question`) requests input via RPC `extension_ui_request` (`select`, `confirm`, `input`,
   `editor`), an inline interactive prompt card anchors directly above the composer — keeping the
   transcript above fully scrollable — with structured option rows, `1–9` hotkeys, inline custom
   answer entry, real checkboxes for multi-select questions, and `Esc` dismissal. Below it sits one
   square composer box, strong line at rest and ink line while typing; typing `/` opens a square
   hairline slash command palette directly above the box merging workflow commands (`/goal`,
   `/plan`, `/review`), dynamic Pi commands from RPC `get_commands` (extensions, prompt templates,
   and skills — excluding `/mcp` which lives in Settings), and client commands (`/new`, `/compact`,
   `/name`, `/thinking`, `/reload`, `/plugins`, `/settings`) with `↑↓` / `⇥` / `⏎` / `⎋` keyboard
   navigation; the foot holds the ghost Model and Thinking `Select` controls plus the active
   session's status & telemetry `Popover` trigger on the left (all opening upward) and the key
   hints + ink `Send ↵` (or `Steer / Follow-up / Stop`) on the right.
5. **Lists** (sidebar rows, starter prompts, shortcuts): rows separated by hairlines. A chosen row
   is the neutral gray, never the accent.
6. **Icons**: one Lucide-style 24×24 family at 1.5px stroke (`src/ui/Icon.tsx`), tinted with
   theme tokens; 12–14pt in rows and controls.

## 5. Components (`src/ui/`)

Every control wraps its `nsh/base` counterpart and shares one size scale with subtle concentric radii:
- `xs`: `h-6` (24pt), `rounded-sm` (6px), `text-xs`, icon 12
- `sm`: `h-7` (28pt), `rounded-sm` (6px), `text-xs`, icon 13
- `md`: `h-8` (32pt), `rounded-md` (8px), `text-xs`, icon 14
- `lg`: `h-8` (32pt), `rounded-md` (8px), `text-sm`, icon 14

Popovers (menus, selects) are `rounded-lg` (10px) with `p-1` and `rounded-sm` (6px) items;
dialogs are `rounded-xl` (14px) with a subtle warm footer surface; tooltips are inverted
`rounded-sm` chips.

## 6. Motion (`src/ui/motion.ts`)

| Surface / change | Motion | Reduced motion |
|---|---|---|
| Hover / press wash, focus line | `transition-colors duration-60 ease-linear` | instant |
| Press | no scale | — |
| Menu / context menu / select / tooltip | fade + scale `0.96 → 1`, 240ms in, 160ms out | instant |
| Project group, telemetry, tool card and thinking expand | `Collapsible` reveal spring `{ 420, 40, 1 }`, chevron `0 → 90deg` 160ms | instant |
| New message | fade + `translateY 4 → 0`, 240ms, `cubic-bezier(.32,.72,0,1)` | instant |
| Working indicator | 6pt square breathing 1.4s while streaming | static square |
| Sidebar collapse, queue banner | `LayoutAnimation` opacity fade | instant |
| Streamed tokens and tool stdout | none (keeps text layout crisp) | none |
