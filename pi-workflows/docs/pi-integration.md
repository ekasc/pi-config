# Confirmed Pi integration points

The tested Pi SDK is `@earendil-works/pi-coding-agent` 0.84.1. This extension uses `pi.registerTool({ name, parameters, execute })`; tool execution receives `(toolCallId, params, signal, onUpdate, ctx)`. `onUpdate` emits live tool progress. Commands use `pi.registerCommand(name, { handler })`.

Pi's documented `input` lifecycle event exposes raw user text as `event.text` and its source. We store only non-extension raw input, unchanged, to validate current-turn evidence; no classification, rewrite, or trigger scanning occurs. Pi does not expose a direct “latest user message” helper in tool context.

`ExtensionContext` exposes `cwd`, `modelRegistry`, UI, and cancellation signal. `modelRegistry.getAvailable()` and `.find(provider,id)` provide dynamic provider-compatible lookup. SDK `createAgentSession({ cwd, model, thinkingLevel, tools, excludeTools, sessionManager: SessionManager.inMemory(cwd), modelRegistry })` creates fresh isolated sessions; `tools` is an allowlist and `excludeTools` removes orchestration names. Sessions support `subscribe`, `prompt`, `abort`, `waitForIdle`, `getSessionStats`, and `dispose`.

Worker usage is read from `getSessionStats()` (input/output/cache read/cache write/cost). Session events provide agent completion. Pi custom entries can persist session-local state, but workflow records use explicit local JSON plus append-only JSONL journal to survive extension/session reloads.

UI integration uses documented `renderCall`, `renderResult`, shared row `context.state`, `onUpdate`, and `ctx.ui.custom()` APIs. The custom browser uses `Component.handleInput`, `matchesKey`, `Key`, `TUI.requestRender`, and the injected UI keybinding context. Installed `pi-tui` declarations expose no official mouse/click component event API, so rows intentionally use keyboard selection and Enter rather than terminal mouse escape sequences.

Sources inspected: Pi `docs/extensions.md`, `docs/sdk.md`, `docs/models.md`, extension examples (notably `subagent/`), `dist/core/extensions/types.d.ts`, `dist/core/sdk.d.ts`, `dist/core/agent-session.d.ts`, and `dist/core/model-registry.d.ts`.
