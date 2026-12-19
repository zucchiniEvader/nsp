# NSP — Native Shell for Pi

A native cross-platform desktop client for the [Pi coding agent](https://pi.dev/) built with [Longbridge Native Shell (`nsh`)](https://github.com/longbridge/nsh) in mixed mode (TSX UI + Rust `nshm` extension).

## Architecture

- **`ext/nsp-native`** (Rust `#[native_module("nsp-native")]`):
  - Spawns and manages long-lived `pi --mode rpc` subprocesses per workspace directory.
  - Implements strict LF-framed JSONL streaming (avoiding Unicode separator splits), request/response ID correlation, stderr capture, and orderly stdin-EOF shutdown.
  - Provides native OS folder selection (`rfd` on the platform main thread), path validation, Git branch detection, and `pi` binary resolution.
- **`src/ui/`** & **`theme.json`** & **`DESIGN.md`**:
  - Token-driven Light & Dark design system in Eta's visual language (monospaced AKR DWG SC NFM face, square corners, hairline rules, neutral palette), Lucide-style SVG icons, and motion tokens.
  - Styled controls wrapping `nsh/base` (`Button`, `Select`, `Menu`, `Dialog`, `Collapsible`, `ToggleGroup`, `TextView`, `DiffView`, `Input`).
- **`src/store/session.ts`** & **`src/features/`**:
  - Reactive Signals store driving streaming Markdown replies, collapsible thinking blocks, tool call cards (`bash` live output, `edit` native `DiffView`), model & thinking-level switching, and `steer` / `follow_up` / `clear_queue` + `abort` workflows.

## Development

```sh
# Type-check Rust & TSX
nsh check

# Bundle & verify zero warnings
nsh build

# Run Rust unit tests + deterministic headless TSX end-to-end tests
PI_BIN="$PWD/tests/mock-pi-rpc.mjs" nsh test

# Launch native desktop app (connects to your local `pi` CLI)
nsh run
```
