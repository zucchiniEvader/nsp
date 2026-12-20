<p align="center">
  <img src="site/icon.png" width="84" height="84" alt="NSP icon" />
</p>

<h1 align="center">NSP — Native Shell for Pi</h1>

<p align="center">
  A warm, native cross-platform desktop &amp; mobile client for the <a href="https://pi.dev/">Pi coding agent</a>,<br />
  built with <a href="https://github.com/longbridge/nsh">Longbridge Native Shell (<code>nsh</code>)</a> and Rust over <code>pi --mode rpc</code>.
</p>

<p align="center">
  <a href="https://zucchinievader.github.io/nsp/"><strong>Release Page</strong></a> ·
  <a href="https://github.com/zucchiniEvader/nsp/releases">Releases</a> ·
  <a href="DESIGN.md">Design System</a> ·
  <a href="LICENSE">MIT License</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/screenshot-dark.png" />
    <img src="site/screenshot-light.png" alt="NSP Desktop Workspace" width="100%" />
  </picture>
</p>

## Highlights

- **Direct Native RPC Bridge (`ext/nsp-native`)**: Long-lived Rust `pi --mode rpc` subprocess manager per workspace with strict LF-framed JSONL streaming, Git branch detection, model & thinking-level switching, steer/follow-up queues, and per-turn Fork / Undo / Redo.
- **Calm, Focused Sessions**: Intermediate thinking blocks and tool calls collapse cleanly by default into one expandable summary row; supports inline `ask_user_question` prompts, slash commands (`/goal`, `/plan`, `/review`, Pi commands), and multimodal image input (`⌘V` paste, drag-and-drop, picker).
- **Unified Right Workspace**: Animated right sidebar combining a read-only workspace file browser (with instant search, syntax/Markdown/PDF/image preview), live Git Changes diff viewer (`Unified` / `Split`), and session-scoped Artifacts preview.
- **Always-On Bot & Cross-Project Memory**: A single persistent assistant sleeping at zero tokens until woken by messages, recurring/one-shot schedules, or Memory Dreaming — able to query history across projects and dispatch background coding sessions.
- **Menu Bar Resident Mode & Key-Milestone Push**: Close-to-tray keeps Bot timers and Mobile Sync online 24/7 with live waiting/running counts; delivers native OS banners plus Bark, ntfy, DingTalk (HMAC-SHA256), and generic Webhook alerts.
- **Parallel Active Tasks Strip**: Auto-hiding top sidebar strip pinning waiting approvals and running sessions/dispatches for one-click jumping.
- **Official MCP, Plugins & Skills**: Built-in UI for global & project MCP servers (stdio & HTTP) with hot-reload, Pi plugin marketplace search & install, and `~/.agents/skills` management.
- **Native Mobile Companion (`mobile/`)**: iOS & Android app pairing via QR / `nsp://` deep link over Tailscale, LAN, or HTTPS to NSP Desktop's built-in Rust WebSocket Sync Server.
- **Bilingual & Theme-Aware**: Full Light & Dark Warm Craft design system with automatic English / 中文 localization following system settings.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/screenshot-bot-dark.png" />
    <img src="site/screenshot-bot-light.png" alt="NSP Always-On Bot" width="70%" />
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/screenshot-mobile-dark.png" />
    <img src="site/screenshot-mobile-light.png" alt="NSP Mobile Companion" width="24%" />
  </picture>
</p>

## Quick Start

Make sure [Pi](https://pi.dev/) (`pi`) and [Longbridge Native Shell](https://github.com/longbridge/nsh) (`nsh`) are installed:

```sh
# Launch native desktop client (connects to your local `pi` CLI)
nsh run

# Type-check Rust & TSX
nsh check
nsh check mobile

# Bundle desktop app
nsh build

# Run Rust unit tests & isolated headless E2E tests
cargo test --manifest-path .nsh/rust/Cargo.toml -p nsp-native
PI_BIN="$PWD/tests/mock-pi-rpc.mjs" nsh test App.test.tsx
```

## Packaging Desktop & Mobile

### macOS Standalone `.app`
Packaged builds enable macOS Notification Center permissions, click-to-focus notification routing, and Launch at Login:

```sh
nsh package --target macos --sign - -o dist --run
```

### Mobile Companion
The native mobile companion lives in [`mobile/`](mobile/) and syncs directly to NSP Desktop (`Settings → Mobile` → enable Sync → scan QR over Tailscale / LAN / HTTPS):

```sh
# iOS Simulator
nsh package --target ios-simulator --run mobile

# Signed iOS device IPA
nsh package --target ios --sign "Apple Development: …" --profile /path/to/profile.mobileprovision -o mobile/dist mobile

# Android APK
nsh package --target android -o mobile/dist mobile
```

## Architecture

- **`ext/nsp-native/`**: Rust `#[native_module("nsp-native")]` extension powering Pi RPC processes, session indexing, read-only workspace files & Git diffs, Always-On Bot timers & background dispatch, cross-project Memory, MCP & Skills bridges, Artifacts HTTP preview, Alerts config + DingTalk HMAC-SHA256, and the Desktop Sync WebSocket/HTTP server.
- **`src/` & `App.tsx`**: Reactive Signals stores (`src/store/`) and native Warm Craft UI (`src/ui/`, `src/features/`, `theme.json`, `DESIGN.md`).
- **`mobile/`**: Pure-TSX native iOS & Android companion sharing `src/sync/protocol.ts` and `src/i18n/`.
- **`site/`**: Static bilingual release page published via GitHub Pages (`.github/workflows/pages.yml`).

## License

[MIT](LICENSE)
