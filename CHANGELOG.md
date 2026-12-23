# Changelog

All notable changes to `@honcho-ai/openclaw-honcho` will be documented in this file.

## [Unreleased]

## [1.8.1] - Unreleased

### Added
- **`apiKey` can be a SecretRef (#179)**: OpenClaw resolves it for the gateway, and `openclaw honcho status`, `ask`, `search` and `setup` resolve it themselves. `setup` keeps the ref and never writes the key behind it to disk. If the ref doesn't resolve, nothing is sent to Honcho; the plugin doesn't fall back to `HONCHO_API_KEY` or a sign-in.
- **The agent says when the Honcho account is out of credits**: in one-on-one chats it tells the person once when saving pauses, with Honcho's reason and the billing link, and once when it is back. `openclaw honcho status` shows the reason, and the gateway log has one line for each turn that wasn't saved.

### Changed
- **Requires OpenClaw 2026.8.1 or later.** Before 2026.8.1, a secret that doesn't resolve, or an unset `${VAR}` in `apiKey`, would stop the gateway from starting. Older OpenClaw versions refuse this release; stay on 1.8.0 there.
- **The agent asks Honcho before it starts work**: the memory instructions name `honcho_ask` as the first call for nearly every task, say when to skip it, and no longer tell the model to prefer the search tools. It asks one specific question at `quick` depth unless the question needs synthesis, and doesn't repeat private details in group chats. Expect more `honcho_ask` calls. The `AGENTS.md` workspace template says the same; copy it again if you use it.
- `openclaw honcho setup` says where a saved API key is set instead of printing its first and last characters.

## [1.8.0] - Unreleased

This release changes how Honcho sessions are named, removes several settings, and moves configuration to the shared `hosts.openclaw` block; read **Changed** and **Removed** before upgrading. It also ships everything merged since 1.7.0.

### Added
- **Browser sign-in (OAuth) in `openclaw honcho setup`**: Sign in to Honcho cloud with a device code, paste an API key, or point at a self-hosted server. The grant is this plugin's own (client `openclaw-honcho`), stored in `hosts.openclaw.oauth` in `~/.honcho/config.json`, and the gateway refreshes it before it expires. `setup` also asks for your name in Honcho and says which name your other Honcho tools use.
- **`hosts.openclaw` in `~/.honcho/config.json`**: The plugin reads its block in the file every Honcho integration shares (`apiKey` or `oauth`, `peerName`, `workspace`, `baseUrl`), below the OpenClaw plugin config and `HONCHO_*`. On first start it writes the peer 1.7.0 used (`owner`) into the block, through `@honcho-ai/harness-plugin-core` 0.2's migration, and touches nothing else in the file. The honcho CLI's top-level key and sign-in are not read, as in every released version. When OpenClaw has no key of its own but the file holds the CLI's sign-in, startup says so and points to `openclaw honcho setup`.
- **Scopes**: Each new Honcho session joins this machine's hostname scope and, when the agent's workspace is in a git repository, the repository's scope. Joining is best effort: a key below workspace level can't join scopes, so after Honcho refuses once the gateway logs one warning, stops trying until restart, and keeps saving messages.
- **`honcho_workspace_chat` (#160)**: An opt-in tool, off unless `enableWorkspaceChat` is `true`, that asks Honcho across every peer and session in the workspace. Anyone who can message the agent can call it.
- **`peerName` config option (#168)**: The owner peer id was hardcoded to `owner`. Set `peerName` in the plugin config, `HONCHO_PEER_NAME`, or `hosts.openclaw.peerName` to share one user representation with another Honcho integration in the same workspace.

### Changed
- **Honcho sessions are named by OpenClaw's session id (#149, #157)**: one rule on every surface (CLI, TUI, Telegram, Discord and the rest), as the other Honcho plugins do. `/new`, `/reset`, `/resume` and the daily/idle resets move the conversation to a new Honcho session: a new `sessionId` where OpenClaw mints one, and `<sessionId>-r<n>` where it resets in place and keeps the id (2026.9.x). Compaction keeps the current session, even when it rotates the `sessionId`. The OpenClaw session key is no longer part of the name. Under `session.dmScope: "main"`, where OpenClaw puts every sender's DMs in one session, each sender gets their own Honcho session (`<sessionId>-<channel>-<senderId>`), so two people DMing the bot never share one. **The ids change:** sessions written by 1.7.0 and earlier (`chat-<provider>-<agent>-<hash>`) keep their messages and are not migrated; new messages go to the new ids. Peer representations are workspace-wide, so what Honcho knows about a person carries over. The per-sender split follows OpenClaw's `session` config: the shared key is `agent:<id>:<session.mainKey>`, or `global` under `session.scope: "global"`, where a turn counts as a group (no peer card) unless its chat is the sender's own.
- **No per-turn `session.context()`**: Before every prompt the plugin used to fetch the peer card, representation and session summary. Now the Honcho directives sit in the memory prompt section, and in one-on-one chats the person's peer card is fetched once per session and re-added from memory on later turns, with no Honcho call. Group chats get no peer card. Recall is on demand, through the tools.
- **Every peer observes only itself**: Owner, participants and agent all join sessions with `observeMe: true, observeOthers: false`. `honcho_ask`, `honcho_session` and `openclaw honcho ask` read the person's own view instead of the agent's view of them (`openclaw honcho ask` drops `--agent`).
- **`honcho_ask` takes `scope`**: one scope name or several (this conversation's repository and host scopes), cleaned the way sessions join them, to answer only from those sessions. A key below workspace level gets a message to ask again without `scope`, not an error.
- **Tools read only the requester's own memory (#158)**: `honcho_session`, `honcho_context`, `honcho_search_conclusions`, `honcho_ask` and `honcho_search_messages` target the sender OpenClaw reports for the tool call (`owner` for operator turns), not whoever spoke last in the channel.
- **Recall is no longer narrowed by `recall`, a behaviour change**: with the `recall` setting removed, an operator who had narrowed it (`recall.ask: "session"`, or `"scope"` with `recall.scopeName`) now gets workspace-wide answers from `honcho_ask` (the participant's own view, across every session in the workspace), not just this session's or one scope's. The gateway logs that the setting is ignored. The agent can narrow a question itself with `honcho_ask`'s new `scope` argument.
- **Long messages are chunked, never lost**: A message over Honcho's 25,000-character limit is saved as `[Part i/N]` parts. Before, one oversized message failed the whole turn with a 422 (#171).
- **`HONCHO_WORKSPACE` replaces `HONCHO_WORKSPACE_ID`.** On the first start, a `HONCHO_WORKSPACE_ID` value is copied once into `hosts.openclaw.workspace` (creating `~/.honcho/config.json` if needed) when neither `HONCHO_WORKSPACE`, the plugin config's `workspaceId` nor the block sets a workspace, and the gateway log lists the move. After that it is never read; if it is still set to a different value, the gateway logs one line to rename it to `HONCHO_WORKSPACE`.
- Requires `@honcho-ai/harness-plugin-core` ^0.2.0 and `@honcho-ai/sdk` ^2.11.0.

### Removed
- **Settings `timeoutMs`, `ownerObserveOthers`, `crossSessionSearch`, `enableMemoryCompatibilityTools`, `captureSystemRuns` and `recall`**, and `HONCHO_TIMEOUT_MS`. An existing config that sets them still loads; the gateway logs one line for each, with the command that removes it.
- **Cron, heartbeat and internal-system runs are never saved**, with no setting to save them: the user didn't write those messages.
- **The legacy `memory_search` / `memory_get` aliases** and the memory-search runtime behind them. OpenClaw's memory-core owns those names.
- **The `about` argument on the tools (#158)**: The model can no longer point a tool at another participant.

### Fixed
- **OpenClaw runtime envelopes are no longer saved as the user's words (#171)**: On CLI backends the user message carried `OpenClaw runtime context:` blocks, `⟦openclaw:ctx⟧` blocks, delivery hints, exec-completion notices and history-gap notes, which the deriver turned into "facts". They are stripped; text without them is unchanged.
- **Inter-session relays are filed under the sending agent (#171)**: Text another agent routed in (`[Inter-session message] … isUser=false`) was saved as the human's. It now goes under that agent's peer, or is skipped when the header names no agent.
- **Active-memory recall runs are no longer saved (#161, #165)**: OpenClaw's recall lookups were stored as messages from `owner`, each in a new Honcho session.
- **Tool calls no longer create empty peers (#158)**: A name the model picked up from the prompt used to mint a new peer beside the real one.
- **Honcho tools return their results in Code Mode (#164)**: Code Mode hands the model only a tool's `details`, which held counts, so every tool looked like it succeeded with nothing in it. `details` now carries the result too.

## [1.7.0] - 2026-09-28

### Changed
- **Honcho attaches beside `memory-core` instead of taking the memory slot (#155)**: `kind: "memory"` is gone from the manifests and the prompt section registers through `registerMemoryPromptSupplement`. Whichever plugin holds `plugins.slots.memory` keeps it; Honcho adds its `honcho_*` tools, hooks and prompt guidance alongside. Enabling the plugin no longer needs the slot, and the loader no longer disables it for not owning one.
- **Legacy slot cleared on first start after upgrading (#155)**: Earlier releases set `plugins.slots.memory` to `openclaw-honcho`. `gateway_start` now removes only that value and leaves other slots alone, so memory-core resumes after the config reload. If the write fails it logs `openclaw config unset plugins.slots.memory` instead.
- **`crossSessionSearch` only affects the legacy `memory_search` alias (#155)**, behind `enableMemoryCompatibilityTools`. memory-core's canonical tool is untouched.

### Fixed
- **`allowConversationAccess` warning read the wrong config path (#155)**: It joined `OPENCLAW_CONFIG_PATH` as a directory, so any custom path silenced the warning. It now reads `api.runtime.config.current()`.

### Removed
- **The memory-slot runtime adapter (#155)**: `createHonchoMemoryRuntime` is gone, since memory-core serves the slot.

## [1.6.0] - 2026-09-23

### Added
- **Per-path recall boundaries (#140)**: `recall.automatic` and `recall.ask` each take `workspace` (default, unchanged), `session` or `scope`, with `recall.scopeName` naming the Honcho scope. `scope` fails closed when empty and falls back to `session` when unnamed. The explicitly invoked tools stay workspace-wide.
- **`captureSystemRuns` (#147)**: Cron and heartbeat runs are no longer saved unless this is `true`. Default `false`.

### Changed
- **Capture saves the current turn (#147)**: `agent_end` slices from the last user message and saves that turn. The persisted watermark, message-identity anchor and the `before_compaction` / `before_reset` flushes are removed. A turn whose flush fails is not retried.
- **`sessions_send` runs are attributed to the sending agent's peer (#147)**, via `sourceSessionKey`.

### Fixed
- **Sender attribution on OpenClaw ≥ 2026.8 (#147)**: The plugin parsed a `Conversation info` text block that current OpenClaw no longer puts in message content, so every message was attributed to `owner`. Sender now comes from `ctx.senderId`, with the text block kept only for pre-2026.8 hosts and `owner` for sender-less runs.
- **Subagent context was unbounded and missed the summary (#140)**: It used peer-level `context()`; it now shares the main `session.context()` path.
- **`honcho_session` reached across sessions (#140)**: It is documented as current-session only but never passed `limitToSession`. It now does.

## [1.5.7] - 2026-09-22

### Fixed
- **Gateway start no longer writes `allowConversationAccess` (#144)**: Since 1.5.4 the `gateway_start` hook set `hooks.allowConversationAccess=true` in the OpenClaw config when it was missing, enabling message capture without the operator asking. It now logs a warning with the `openclaw config set` command instead, as the README documents. The install step and `openclaw honcho setup` still set the flag deliberately.

## [1.5.6] - 2026-09-21

### Added
- **Telemetry headers (#141)**: Requests carry `X-Honcho-Host`, `X-Honcho-Plugin` and `X-Honcho-Agent-Model`. The model header needs `hooks.allowConversationAccess`.

### Changed
- **Legacy `memory_search` / `memory_get` aliases are opt-in (#125)**: Behind `enableMemoryCompatibilityTools` (default `false`). Modern OpenClaw provides these names itself, so the plugin's registrations were shadowed and warned on every load.
- **`@honcho-ai/sdk` upgraded to 2.5.0 (#139)**.

### Fixed
- **Capture watermark no longer relies on array positions (#136)**: It anchors on message identity, so a runtime that passes only the current turn to `agent_end` no longer selects an empty range.
- **The context hook wiped the watermark every turn (#137, #138)**: Passing `metadata` to `session()` replaces stored metadata; it now doesn't.
- **Imports moved off the `openclaw/plugin-sdk` barrel (#127)**: OpenClaw removed it in 2026.8.2.

### Documentation
- Document the `plugins.slots.memory` requirement and `plugins enable` on 2026.6.x and 8.x (#133).

## [1.5.5] - 2026-08-24

### Fixed
- **update check resolving `package.json`**: The version lookup now tries both the built and source layouts, validates the package name, and degrades to skipping the update check instead of throwing.

## [1.5.4] - 2026-08-20

### Fixed
- **Auto-fix missing `allowConversationAccess` (#122)**: The plugin now writes `hooks.allowConversationAccess=true` to the OpenClaw config at startup if it's missing, then prompts for a gateway restart. Without this flag, message capture silently fails. Also auto-set during `openclaw honcho setup`.

### Added
- **Update check at gateway start (#122)**: The plugin checks npm for newer versions on each gateway start and logs a notice if one is available.

## [1.5.3] - 2026-07-30

### Fixed
- **OpenClaw plugin API compatibility (#118)**: register the prompt builder and memory runtime through the unified `registerMemoryCapability` API, and derive subagent parent IDs directly from the trusted requester session key instead of the removed `before_agent_start` hook. The minimum supported OpenClaw version is now `2026.4.7`.
- **Memory-slot search scoping**: the memory runtime now passes the session key per call via `search({ sessionKey })` and matches the current `MemoryPluginRuntime` shape (async `getMemorySearchManager({ agentId })`), so `crossSessionSearch: false` scopes correctly through the memory slot instead of always spanning sessions.

## [1.5.2] - 2026-07-17

### Fixed
- **`crossSessionSearch` flag now actually toggles search strategy (#113)**: `memory_search` was always session-scoped regardless of the flag, so cross-session queries returned `[]`. Config default (`true`) now spans the participant peer's sessions; `false` scopes to the active session. Adds optional `crossSessionSearch` parameter on `memory_search` for per-call override.
- **`flushMessages` reliability (#108)**: chunk `addMessages` under Honcho's 100/request limit and stop clobbering `lastSavedIndex`, preventing lost or duplicated messages on large or repeated flushes.
- **No spurious API-key warning for self-hosted deployments (#109)**: only `api.honcho.dev` is treated as the managed cloud, so self-hosted instances on a custom domain no longer log a missing-API-key warning on startup and now correctly report `provider: "honcho-selfhosted"`.

## [1.5.1] - 2026-05-21

### Fixed
- **ClawHub display name (#101)**: Re-publish to ClawHub so the package picks up the `name: "Honcho Memory"` field added to `openclaw.plugin.json`. Previous 1.5.0 ClawHub artifact was built from a commit that predated the display-name addition and showed no display name in `clawhub package inspect`.

## [1.5.0] - 2026-05-15

### Changed
- **Stable session IDs (#96)**: Honcho session IDs are now bounded, hashed, and derived from the normalized OpenClaw session key plus agent ID instead of `messageProvider`.
- **Session metadata (#96)**: Captured sessions now keep the original OpenClaw session key, session class, provider, and last OpenClaw session ID.
- **Scoped memory lookup (#96)**: Session-scoped memory search now matches only the active Honcho session.
- **Honcho SDK usage (#96)**: `honcho_session` now passes representation search through the SDK's `representationOptions` shape.

## [1.4.1] - 2026-04-29

### Fixed
- **ClawHub packaging**: Include compiled `dist/` output in ClawHub archive so the plugin loads correctly after install.

## [1.4.0] - 2026-04-27

Per-sender participant peers when the channel emits `sender_id` (group chats
and many 1:1s — see README). No sender metadata → `owner` peer (operator/system
fallback: CLI runs, webchat-direct, cron, etc.). Routing controlled by
`defaultUnknownPolicy` in `~/.honcho/openclaw-peers.json`: existing installs
default to `"owner"` (pre-1.4.0 merge behavior); fresh installs default to
`"per-sender"`.

### Added
- **Multi-peer**: `extractSenderId` parses `sender_id` from each inbound `Conversation info` block; both capture and `before_prompt_build` resolve a peer per sender from the current message, so the right participant is targeted on every turn — including when the speaker changes between turns. Peer IDs derive from the channel ID, sanitized to `[A-Za-z0-9_-]` and truncated to Honcho's 100-char limit. Switching `defaultUnknownPolicy` after the fact only affects new messages — already-captured messages stay where they originally landed.
- **`-p, --peer <id>` on `honcho ask` and `honcho search`**: query memory from a specific participant's perspective.
- **Peers file `~/.honcho/openclaw-peers.json`**: `sender_id` → peer ID map, auto-seeded by the plugin and hand-editable. Top-level `defaultUnknownPolicy` (`per-sender` for fresh installs, `owner` for legacy files without the field) controls auto-seeding; auto-seeded peers get `autoSeeded: true` metadata. Override path via `OPENCLAW_HONCHO_PEERS_FILE`.
- **Session metadata `participantSenderId`**: last active sender, used by tools to resolve the session's current participant peer.

### Fixed
- **`ensureInitialized()` race could corrupt workspace metadata**: now guarded by a shared init promise.
- **`crossSessionSearch` rejected by OpenClaw config validation**: option existed in code since 1.3.0 but was missing from the plugin manifest's `configSchema`/`uiHints`. Now declared.

## [1.3.3] - 2026-04-16

### Fixed
- **Correct owner/agent peer routing for memory files during setup (#61)**: `MEMORY.md`, `memory/`, and `canvas/` were incorrectly routed to the owner peer — they are agent state (session logs, curated memory, working scratch), not user profile data. Only `USER.md` is genuinely about the owner. Moved `MEMORY.md` to the agent file list, renamed `OWNER_DIRS` to `AGENT_DIRS`, and restructured `scanWorkspace` so agent files and dirs are only collected when an `agentId` is known. In shared workspaces, the default agent's candidate list includes shared roots, so nothing is missed. Eliminates the previous double-collection bug where `memory/`/`canvas/` in shared roots were uploaded to both the owner and agent peers.

## [1.3.2] - 2026-04-09

### Added
- **Configurable HTTP timeout for self-hosted Honcho (#54)**: New `timeoutMs` config option (or `HONCHO_TIMEOUT_MS` env var) sets the HTTP timeout in milliseconds for Honcho SDK requests. Useful for self-hosted deployments backed by slower local models that exceed the SDK's default timeout. Both config and env paths validate for positive finite numbers. Contributed by @ksullivan27.

## [1.3.1] - 2026-04-09

### Fixed
- **`honcho setup` now migrates memory files for all configured agents (#53, #46)**: Previously, setup only scanned and uploaded files for the default agent. Now performs two-phase scanning — owner files from shared workspace roots, then agent-specific files (SOUL.md, AGENTS.md, etc.) from each agent's workspace path. Files are routed to the correct `agent-{id}` peer. Deduplicates by (filePath, peerId) to prevent double-uploads. Normalizes agent IDs with duplicate detection and user-facing warnings. Contributed by @jodok.

## [1.3.0] - 2026-04-09

Minor version bump: this release replaces the memory tool implementation (not just
a bug fix) and makes cross-session memory access configurable — both are behavioral
changes that affect how agents interact with the memory subsystem.

### Added
- **Honcho-native `memory_search` and `memory_get` tools (#52, #45)**: Self-contained implementations that replace the deleted `api.runtime.tools` passthrough. Tools use TypeBox schemas, return structured JSON with provider/status metadata, and degrade gracefully with structured error payloads when the backend is unavailable. Contributed by @bcdonadio; foundational runtime adapter by @slideshow-dingo.
- **Configurable `crossSessionSearch` option**: `memory_search` and `memory_get` now default to cross-session access (`crossSessionSearch: true`), matching Honcho's design for cross-session exploration and user representation. Set `crossSessionSearch: false` in plugin config to restrict tools to the active session and its children only. This replaces the previous hardcoded session scoping from #52.
- **Backward-compatible runtime registration guard (#52)**: `registerHonchoMemoryRuntime()` now checks for `api.registerMemoryRuntime` before calling it, so the plugin loads cleanly on older OpenClaw hosts that don't expose the memory runtime API.
- **Memory runtime + passthrough test suites (#52)**: 6 tests covering session-scoped search, cross-session rejection, transcript slicing, snippet range clamping, null ownerPeer handling, and tool registration.

### Fixed
- **Stale tool names in `workspace_md/AGENTS.md` (#49)**: Default agent template referenced deprecated tool names (`honcho_profile`, `honcho_search`, `honcho_recall`, `honcho_analyze`) that no longer exist since v1.2.0. Updated all references to match registered tools and added parameter hints.
- **Snippet line range could exceed transcript length (#52)**: `sliceLines` and `findSnippetLineRange` now clamp `endLine` to the actual transcript length, preventing out-of-bounds ranges in `memory_search` results.
- **ownerPeer null access in runtime (#52)**: `buildSessionTranscript` and `search` now guard against uninitialized `ownerPeer`, throwing a descriptive error instead of a `TypeError`.

## [1.2.2] - 2026-03-31

### Fixed
- **Memory passthrough no longer crashes when `memory-core` is disabled (#37, #41)**: Added a guard in `memory-passthrough.ts` that checks for the existence of `createMemorySearchTool`/`createMemoryGetTool` before calling them. When `memory-core` is disabled, accessing these methods threw a `TypeError` on every tool resolution cycle. The guard returns `null`, which OpenClaw handles gracefully.
- **ClawHub plugin API version compatibility**: `pluginApi` range updated from `>=1.0.0` to `>=2026.3.22` to match OpenClaw's unified versioning scheme. The old value worked by accident (2026 > 1 in semver comparison) but was semantically meaningless. See OpenClaw #53157 for the upstream change that eliminated the separate plugin API version constant.
- **`disableDefaultNoisePatterns` missing from plugin manifest (#38)**: The config option was documented in the README but missing from `openclaw.plugin.json`'s `configSchema` and `uiHints`, causing OpenClaw config validation to reject it.

## [1.2.1] - 2026-03-25

### Fixed
- **`honcho setup` preserves config on re-run (#30)**: Previously, re-running setup would wipe existing API key, base URL, and workspace ID if the user pressed Enter without typing. Now shows masked existing values and skips prompts unless `--reconfigure` is passed.
- **Rate limit safety during setup**: Added 1.5s cooldown after initial API calls and 250ms delay between file uploads to stay under Honcho's 5 req/sec limit.
- **Per-file upload error handling**: File uploads now show progress indicators and a summary, with individual error handling instead of failing the entire batch.

## [1.2.0] - 2026-03-24

### ⚠ Breaking Changes
- **Tool consolidation and renames**: `honcho_recall` and `honcho_analyze` merged into **`honcho_ask`** (with `depth='quick'|'thorough'`). `honcho_profile` merged into **`honcho_context`** (with `detail='card'|'full'`). `honcho_search` renamed to **`honcho_search_conclusions`**. Update any agent prompts or workspace docs that reference the old tool names.

### Added
- **`honcho_search_messages` tool**: Workspace-level message search with hybrid semantic + full-text matching. Filter by sender (`from: "user"` | `"agent"` | `"all"`), date range, and metadata. Uses `peer.search()` for sender filtering — in multi-agent setups, `from: "agent"` resolves to the calling agent's peer.
- **`honcho_ask` tool** (replaces `honcho_recall` + `honcho_analyze`): Ask Honcho a question and get a direct answer. `depth='quick'` for factual lookups, `'thorough'` for synthesis.
- **`honcho_context` tool** (replaces `honcho_profile`): User knowledge across all sessions. `detail='card'` for key facts, `'full'` for broad representation.
- **Configurable noise filtering**: New `noisePatterns` config option to add custom message filters. Patterns support exact match, prefix match, and regex (e.g. `/^HEARTBEAT/i`). Custom patterns merge with built-in defaults. Set `disableDefaultNoisePatterns: true` to use only your own patterns.
- **`ownerObserveOthers` config option**: Controls whether the owner peer observes agent messages in Honcho's social model. Defaults to `false`. Set to `true` for perspective-aware memory where the user's representation reflects the full conversational context.
- **Pre-compaction and pre-reset message flush**: Messages are now saved to Honcho before session compaction or `/new`/`/reset`, preventing data loss.
- **Timestamp stripping**: Leading OpenClaw-injected timestamps are stripped from messages before saving to Honcho.
- **Memory prompt section builder**: Tool selection guidance is now injected via `registerMemoryPromptSection` instead of bloating individual tool descriptions (~2,200 token reduction per LLM call).

### Changed
- **`honcho_session` uses runtime session key**: Previously hardcoded to `"default"`, now derives the session key from `buildSessionKey(toolCtx)` to match the capture hook. Fixes session lookup in multi-session setups.
- **Tool descriptions trimmed**: All tool descriptions reduced from 200-400 words to 1-2 sentences. `additionalProperties: false` added to all schemas. Structured `details` returned from all tools.
- **Synced with OpenClaw plugin SDK updates**: `definePluginEntry`, `appendSystemContext`, compaction/reset hooks.
- **Plugin load logging**: "Honcho memory plugin loaded" now logs once per process instead of per workspace registration, reducing log noise in multi-agent setups.

## [1.1.1] - 2026-03-03

### Added
- **Parent observer peer in subagent sessions**: The spawning agent's peer is now added as a silent observer (`observeMe: false, observeOthers: true`) in subagent Honcho sessions, giving the parent agent visibility into subagent activity.
- **Timestamp-preserving message capture**: Messages captured while the plugin is active retain their original timestamps in Honcho.

### Changed
- **Context hook moved to `before_prompt_build`**: Replaced the `before_agent_start` hook with `before_prompt_build` to accurately capture the turn-start message index before the prompt is assembled.
- **Session metadata updated for subagents**: Subagent session metadata now records `parentPeerId` (replacing the old `parentAgentKey` field).

### Fixed
- **Subagent parent peer resolution via `subagent_spawned` hook**: Parent peer is now reliably resolved for all spawn paths. `before_agent_start` builds an authoritative `sessionKey→agentId` map; `subagent_spawned` uses it to store the child→parent agent ID in a module-level `subagentParentMap`, replacing fragile session-key string parsing.
- **Absolute message watermarking for capture dedupe**: `lastSavedIndex` is now treated as an absolute index in `event.messages` (instead of a turn-local offset), preventing stale-offset drops on turn 2+ while still respecting `turnStartIndex` on first run.
- **Inbound metadata stripping aligned with OpenClaw**: `cleanMessageContent` now strips OpenClaw platform metadata blocks (Conversation info, Sender, Thread starter, Replied message, Forwarded message, Chat history, and Untrusted context headers) before saving to Honcho, matching `strip-inbound-meta.ts` behavior.
- **File upload throttling in `honcho setup`**: Added a 250 ms delay between file uploads to stay under Honcho's 5 req/sec rate limit.

## [1.1.0] - 2026-02-26

### Added
- **Multi-agent peer system**: Each OpenClaw agent now gets its own Honcho peer (`agent-{id}`) instead of sharing a single `"openclaw"` peer. Peer mappings are stored in workspace metadata with auto-scan recovery for agent renames.
- **Subagent support**: Sub-agent sessions are detected via session key format and receive user context from the owner peer via `agentPeer.context({ target: ownerPeer })`.
- **`honcho setup` CLI command**: Interactive wizard for first-time configuration — prompts for API key, base URL, and workspace ID, scans for existing memory files, and uploads them to Honcho.
- **`--agent` flag on `honcho ask`**: Query Honcho as a specific agent peer (e.g., `openclaw honcho ask --agent beta "What do you know?"`).
- **`sessionKey` parameter in `honcho_session` tool schema**: Previously the tool accepted but never declared this parameter in its TypeBox schema.

### Changed
- **Modular file structure**: Monolithic `index.ts` split into `state.ts`, `helpers.ts`, `hooks/`, `tools/`, and `commands/` modules. No circular dependencies.
- **Tool registration uses factory pattern**: `honcho_recall`, `honcho_analyze`, and `honcho_session` now receive `toolCtx` to resolve the correct per-agent peer.
- **Session metadata enriched**: Sessions now carry `agentId` (and `isSubagent`/`parentAgentKey` for sub-agent sessions) in their metadata.
- **`honcho status` output**: Now shows the default agent, its peer mapping, and all mapped agent peers.

### Fixed
- **Workspace metadata no longer erased on init**: `ensureInitialized()` previously called `setMetadata({})` unconditionally on every request, wiping any existing workspace metadata. Now reads existing metadata and preserves it.
- **`honcho setup` preserves existing workspace metadata**: Uses read-merge-write instead of overwriting with `{}` on re-runs.
- **Message content cleaning scoped to self-references only**: `cleanMessageContent` now only strips Honcho's own injected blocks (`<honcho-memory>` tags and honcho HTML comments) to prevent feedback loops. Platform headers, message IDs, and other metadata are preserved as useful provenance data.

## [1.0.3] - 2026-02-11

### Added
- **`honcho_setup` ClawHub skill**: Interactive skill for guided plugin installation and workspace migration from within an agent session.

### Changed
- **Simplified `install.js`**: Migration logic moved out of the postinstall script into the setup skill. The install script now prints guidance directing users to run setup manually.

## [1.0.2] - 2026-02-05

### Added
- **QMD (Query-Model-Document) integration**: Added QMD support for structured document querying within Honcho sessions.
- **LICENSE**: Added MIT license file.
- **Community links and documentation**: Expanded README with community resources.

## [1.0.1] - 2026-02-02

### Fixed
- Removed check for source docs that blocked installation when workspace files were missing.
- Package renamed to `@honcho-ai/openclaw-honcho` for npm compatibility.
- Package compatibility fixes for OpenClaw standard plugin format.
- Build errors resolved for clean `pnpm build`.

## [1.0.0] - 2026-01-28

### Added
- Initial release of the Honcho memory plugin for OpenClaw.
- **Core hooks**: `gateway_start` (client init), `before_agent_start` (context injection), `agent_end` (message capture).
- **Tools**: `honcho_session` (session history), `honcho_profile` (user profile), `honcho_search` (semantic search), `honcho_context` (session context), `honcho_recall` (dialectic recall), `honcho_analyze` (conversation analysis).
- **CLI commands**: `honcho status`, `honcho ask`, `honcho search`.
- **Memory passthrough**: Bridges OpenClaw's built-in memory events to Honcho sessions.
- **Install script**: Automated workspace migration with file archiving to `archive/` directory.
- Watermark-based incremental message sync to avoid duplicates.
- Owner/agent peer model with configurable observation permissions.
