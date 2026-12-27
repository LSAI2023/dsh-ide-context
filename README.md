# dsh-ide-context

English | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) bundle that carries what you are doing in your IDE right now into each model turn: the files currently open and the current text selection (file path, zero-based line/character range, selected text).

It reads the **Claude Code IDE integration** bridge — the same `~/.claude/ide/<port>.lock` files and MCP-over-WebSocket protocol the Claude Code CLI uses — so one bundle serves both **IntelliJ IDEA** and **Visual Studio Code**.

## Install

```sh
dsh plugin add github:LSAI2023/dsh-ide-context
```

Then boot a profile that lists this bundle:

```sh
dsh --profile web
```

## Config

Users override any key in their profile's `cordis.patch.yml` (it applies after every bundle layer):

```yaml
- id: ide-context
  config:
    refreshIntervalMs: 30000  # optional; omit or 0 to inject on every changed turn
    pollIntervalMs: 5000      # optional; how often opened files / selection are polled
    lockDir: ~/.claude/ide    # optional; where the IDE <port>.lock files live
```

`refreshIntervalMs` must be a non-negative safe integer. Omission or `0` injects whenever the IDE state changed since the last injection; a positive value additionally suppresses injections within that many milliseconds of the latest one. `pollIntervalMs` defaults to `5000`. `lockDir` defaults to `~/.claude/ide`.

## What the model sees

On each turn whose IDE state changed, one source-tagged context message like:

```text
ide context (turn 1):
ide: IntelliJ IDEA
opened files (2):
- /work/project/src/main/java/com/example/Main.java
- /work/project/pom.xml
The user selected lines 15 to 19 from /work/project/src/main/java/com/example/Main.java:
    public static void main(String[] args) {
        System.out.println("hello");
    }

This may or may not be related to the current task.
```

The selection block uses Claude Code's editor-selection structure: a 1-based inclusive line range, the selected text, and a fixed "may or may not be related" tail. Opened files are resolved by the IDE whose workspace exactly matches the session's working directory, falling back to the newest lock when none matches.

## Web UI

In Web profiles the bundle also ships a browser half. It renders a compact chip in the composer tool row on the left (`conversation.input.left`) showing the live IDE state for the current session's workspace:

- when text is selected: the selected file and its 1-based inclusive line range, e.g. `Main.java:15–19`, plus the number of opened files (for example `4 files`);
- otherwise: the first opened file and a `+N` count for additional opened files;
- the complete opened-file list and full paths are available in the tooltip.

The chip polls an owner-only Host route (`/api/ide-context/snapshot`) once a second and hides itself when the session has no workspace, the IDE has reported nothing, or the shared bridge is following a different workspace. The route is read-only: the bridge follows only the workspace of the session that most recently ran a turn, so parallel sessions from other projects (extra browser tabs, simultaneous TUI use) never fight over one IDE connection. Only file paths and line numbers are sent to the browser; the selected text is never in this UI payload and remains model-visible only through the per-turn context message. Other profiles (TUI, headless) keep using only the Host-side injection.

## Requirements

- DeepSeek Harness `0.4.0-rc.1` or newer within the `0.4.x` line (declared by `engines.dsh: ^0.4.0-rc.1`).
- A running Claude Code IDE session that has written a valid `~/.claude/ide/<port>.lock` file.
- The sandbox must permit reading `~/.claude/ide`; when it does not, the plugin logs a warning and injects nothing.

## Notes

- **Workspace matching** — the bridge prefers the IDE whose `workspaceFolders` contains the session's working directory (exact or a parent directory), then falls back to the newest lock. With both IntelliJ and VS Code open, the project you launched dsh from wins.
- **Project-scoped results** — opened files and the selection are filtered to the session's working directory and the matched IDE's `workspaceFolders`; files from unrelated projects and virtual documents (`git:`, `output:`, …) are dropped so only the current project's context is returned.
- **IntelliJ selection is push-based** — a selection made before the plugin connected is not backfilled; VS Code additionally supports polling.
- **Platforms** — native macOS and native Windows are supported (`~/.claude/ide` resolves to `C:\Users\<user>\.claude\ide` on Windows; drive letters compare case-insensitively). WSL (Linux host + Windows IDE) path/host conversion is not implemented yet.
- The runtime peer dependency `@deepseek-ai/dsh-llm` and dependency `@deepseek-ai/schemastery` resolve from the DeepSeek Harness installation.
- **Upgrading from 0.1.x** — readings are stored with the producer-owned source kind `plugin:ide-context`. DSH's v4 session migration assigns the same kind to the legacy `plugin` sources, so existing sessions keep their injection history and do not inject twice after the upgrade.

## Development

This repository is self-contained: the TypeScript source lives in `src/` and builds to the published `index.js` with esbuild.

```sh
npm install            # devDependencies (esbuild, typescript, @types/node, vitest, DSH 0.4.0-rc.1 type packages)
npm run check:types    # type-check src/ against DSH 0.4.0-rc.1
npm run build          # bundle src/index.ts -> index.js and copy src/client.js -> client.js
npm run check:build    # rebuild and fail if the committed index.js or client.js drifts from src/
npm test               # build, unit tests, and the live smoke test against a local fake IDE bridge
```

The build keeps `@deepseek-ai/*` and `node:*` external, so the runtime dependencies resolve from the DeepSeek Harness installation exactly as before.

> `index.js` and `client.js` are committed build artifacts: the package is consumed directly from GitHub as compiled JS, so they must stay in sync with `src/`. After editing `src/`, run `npm run build` (or `npm run check:build` to rebuild and fail if an artifact drifts). A one-time `node install-hooks.mjs` enables a pre-commit check, and CI enforces the same guard.

## Source

The implementation is split into focused modules under `src/`:

- `src/index.ts` — assembly entry point: re-exports the public API and wires the pre-step listener.
- `src/types.ts` — domain model (`IdeSnapshot`, `IdeSelection`) and configuration schema.
- `src/constants.ts` — shared names, defaults, and tunables.
- `src/platform.ts` — path/URI handling behind a `Platform` seam (Windows-ready).
- `src/lock.ts` — lock-file discovery and workspace selection.
- `src/ws.ts` — zero-dependency RFC 6455 WebSocket client.
- `src/protocol.ts` — MCP tool-result parsing.
- `src/bridge.ts` — connection lifecycle + snapshot maintenance (`IdeBridge`).
- `src/format.ts` — snapshot rendering behind a `SelectionRenderStrategy`.
- `src/client.js` — Web client half registered into `conversation.input.left`; copied verbatim to `client.js` by the build.
- `tests/ide-context.spec.ts` — unit tests for lock discovery, rendering and the DSH 0.4 pre-step integration.
- `tests/client.spec.ts` — checks the browser module registers its slot entry and locale dictionaries.
