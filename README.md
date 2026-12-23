# Honcho Memory Plugin for OpenClaw

[![Honcho Banner](./assets/honcho_claw.png)](https://honcho.dev)

AI-native memory with dialectic reasoning for OpenClaw. Uses [Honcho's](https://honcho.dev) peer paradigm to build and maintain separate models of the user and the agent — enabling context-aware conversations that improve over time. No local infrastructure required.

This plugin runs alongside OpenClaw's built-in memory (`memory-core`) rather than replacing it. memory-core keeps the memory slot and its file-based memory; Honcho adds its own `honcho_*` tools, prompt guidance and message capture beside it. During setup, existing memory files can optionally be uploaded to Honcho.

## Install

```bash
openclaw plugins install @honcho-ai/openclaw-honcho
openclaw plugins enable openclaw-honcho
openclaw config set plugins.entries.openclaw-honcho.hooks.allowConversationAccess true
openclaw honcho setup
openclaw gateway restart
```

> **Important:** The `allowConversationAccess` is required to save new messages to Honcho. The plugin will log a warning at startup if this flag is missing.

`openclaw honcho setup` signs you in to Honcho cloud in the browser (or takes an API key, or a self-hosted URL), writes the config, and optionally uploads any legacy memory files to Honcho.

<details>
<summary>Alternative: ClawHub Skill</summary>

Use the `honcho-setup` skill to run migration interactively from within a chat session:

```bash
# 1. Install the skill
npx clawhub install honcho-setup
# 2. Restart OpenClaw to pick up the new skill
# 3. Install the plugin
openclaw plugins install @honcho-ai/openclaw-honcho
# 4. Restart the gateway
openclaw gateway restart
# 5. Open an agent session and invoke the skill
#    The skill will prompt for your Honcho API key and run setup interactively
```
</details>

## Running alongside memory-core

Honcho does not take `plugins.slots.memory`. `memory-core` (or whichever memory plugin you select) keeps the slot, and Honcho attaches beside it with its own tools, hooks and prompt section.

Versions before 1.7.0 set the slot to `openclaw-honcho`. On its first startup after upgrading, Honcho clears only that legacy slot value through OpenClaw's config writer; the normal config reload then restores `memory-core` as the default. A locked or failed config write logs the recovery command instead:

```bash
openclaw config unset plugins.slots.memory
openclaw gateway restart
```

## Migrating Legacy Memory

If you have existing workspace memory files (`USER.md`, `MEMORY.md`, `IDENTITY.md`, `memory/`, `canvas/`, etc.), `openclaw honcho setup` will detect them and offer to migrate them.

Migration is **non-destructive** — files are uploaded to Honcho. Originals are never deleted or moved.

### Legacy files

**User/owner files** (content describes the user):
- `USER.md`, `MEMORY.md`
- All files in `memory/` and `canvas/` directories (treated as user content)

**Agent/self files** (content describes the agent):
- `SOUL.md`, `IDENTITY.md`, `AGENTS.md`, `TOOLS.md`, `BOOTSTRAP.md`

### Upload to Honcho

Files are uploaded via `session.uploadFile()`. User/owner files go to the owner peer; agent/self files go to the agent peer (`agent-{agentId}`, e.g. `agent-main`).

### Update workspace docs

The plugin ships template files in `node_modules/@honcho-ai/openclaw-honcho/workspace_md/`. Copy or merge these templates into your workspace for `AGENTS.md`, `SOUL.md`, and `BOOTSTRAP.md`. These templates reference the Honcho tools (`honcho_context`, `honcho_search_conclusions`, `honcho_ask`, `honcho_search_messages`, `honcho_session`) instead of the old file-based memory system.

## Configuration

Run `openclaw honcho setup` to configure interactively, or set values directly in `~/.openclaw/openclaw.json` under `plugins.entries["openclaw-honcho"].config`.

| Key                    | Type       | Default                    | Description                               |
| ---------------------- | ---------- | -------------------------- | ----------------------------------------- |
| `apiKey`               | `string`   | —                          | Honcho API key. Leave it unset after signing in with `openclaw honcho setup`; see [Sign-in and the shared config file](#sign-in-and-the-shared-config-file). |
| `workspaceId`          | `string`   | `"openclaw"`               | Honcho workspace ID. |
| `baseUrl`              | `string`   | `"https://api.honcho.dev"` | API endpoint, for self-hosted Honcho. |
| `peerName`             | `string`   | `"owner"`                  | Honcho peer id for the owner (CLI runs, migration, unknown senders under the `owner` policy). Set it to your user peer in another integration, in the same workspace, to share one representation. |
| `noisePatterns`        | `string[]` | built-in defaults          | Patterns to skip messages. User-provided patterns are merged with built-in defaults (unless `disableDefaultNoisePatterns` is set). |
| `disableDefaultNoisePatterns` | `boolean` | `false`           | When `true`, built-in noise patterns are not applied — only `noisePatterns` entries are used. |
| `enableWorkspaceChat`  | `boolean`  | `false`                    | Register `honcho_workspace_chat`, which answers from every participant's memory in the workspace. Off by default: anyone who can message the agent can ask it. |

### Sign-in and the shared config file

Each setting is resolved in this order, highest first:

1. The plugin config above (`plugins.entries["openclaw-honcho"].config`).
2. Environment variables: `HONCHO_API_KEY`, `HONCHO_BASE_URL`, `HONCHO_WORKSPACE`, `HONCHO_PEER_NAME`.
3. `hosts.openclaw` in `~/.honcho/config.json`, the block this plugin owns in the file every Honcho integration shares: `apiKey` or `oauth`, `peerName`, `workspace`, `baseUrl`.
4. The defaults above.

Browser sign-in stores this plugin's own OAuth grant in `hosts.openclaw.oauth`; the gateway refreshes it before it expires. Sign-in is for Honcho cloud only; self-hosted Honcho uses an API key, or none.

On its first start, 1.8.0 writes `hosts.openclaw` with the peer 1.7.0 used (`owner`), and touches nothing else in the file: not the top level, not other integrations' blocks. The honcho CLI's top-level `apiKey` and sign-in are never read. If they're the only credential in the file, startup logs that OpenClaw has no key of its own and to run `openclaw honcho setup`.

### One Honcho workspace per agent

All agents share one Honcho workspace by default. To give an agent its own, put a `.honcho/config.json` in that agent's OpenClaw workspace folder (`openclaw agents list` shows it):

```jsonc
// ~/.openclaw/workspace-sales/.honcho/config.json
{
  "workspace": "sales-team",
  "aiPeer": "sales-bot" // optional; the default is agent-<id>
}
```

Restart the gateway, then check it with `openclaw honcho status`. The Claude Code and Codex plugins read the same file, so a folder they share can hold one file, with a `hosts.openclaw` block for anything specific to OpenClaw.

- The file wins over the plugin config, the environment and `~/.honcho/config.json`. The nearest file at or above the folder applies, up to but not including your home folder, so agents that share a folder share its settings.
- Only `workspace` and `aiPeer` are read. An agent can usually edit its own folder, so a server, a key or your peer name is ignored there, with a warning.
- Files are read when the gateway starts. A later edit waits for a restart.
- If the file is broken, that agent's memory is paused and the log says why. Nothing goes to the shared workspace instead.
- Messages already saved stay in the old workspace.

This keeps agents' memories apart; it is not a security boundary. An agent that can edit its folder can pick another workspace for the next restart, and every workspace uses the same Honcho key.

### Removed in 1.8.0

`timeoutMs`, `ownerObserveOthers`, `crossSessionSearch`, `enableMemoryCompatibilityTools`, `captureSystemRuns` and `recall` are ignored. An existing config that sets them still loads; the gateway logs a line for each with the command that removes it. `HONCHO_WORKSPACE_ID` is copied once into `hosts.openclaw.workspace` on the first start of 1.8.0 (when nothing else sets a workspace) and is not read after that; use `HONCHO_WORKSPACE`. `HONCHO_TIMEOUT_MS` is no longer read.

### Self-Hosted / Local Honcho

Run `openclaw honcho setup --reconfigure`, choose **Self-hosted Honcho**, and enter your instance's URL (e.g., `http://localhost:8000`) and, if it has auth on, an API key.

For setting up a local Honcho server, see the [Honcho local development guide](https://github.com/plastic-labs/honcho?tab=readme-ov-file#local-development).

### Noise Filtering

The plugin automatically drops messages that match noise patterns before saving to Honcho. Built-in defaults filter:

- `HEARTBEAT_OK` — assistant heartbeat acknowledgments
- `A scheduled reminder has been triggered` — cron reminder boilerplate
- `Execute your Session Startup sequence now` — session startup commands
- `Queued messages from` — queued message wrapper headers

Add custom patterns via `noisePatterns` in your config:

```json
{
  "plugins": {
    "entries": {
      "openclaw-honcho": {
        "config": {
          "noisePatterns": ["my custom noise string"]
        }
      }
    }
  }
}
```

Custom patterns are merged with the built-in defaults. Each pattern matches if the message **equals** it or **starts with** it. Patterns starting with `/` are treated as anchored regex (e.g., `/^HEARTBEAT/i`).

### Observation

Every peer in a session is reasoned about from its own messages: `observeMe: true`, `observeOthers: false`, for the owner, every participant and the agent. No peer builds a model of another, so every tool reads a person's own representation. (Before 1.8.0 the agent observed everyone and `honcho_ask` read the agent's view of the user; `ownerObserveOthers` is gone.)

### Peer Mappings

Map `sender_id` → Honcho peer ID in `~/.honcho/openclaw-peers.json` (override with `OPENCLAW_HONCHO_PEERS_FILE`). New senders are added automatically; edit `peers` to alias or merge identities, then **`openclaw gateway restart`** so the gateway reloads the file.

```json
{
  "version": 1,
  "defaultUnknownPolicy": "per-sender",
  "peers": {
    "U0EXAMPLE01": "user",
    "telegram-1234567890": "user"
  }
}
```

- **`defaultUnknownPolicy`** controls how unknown `sender_id`s are seeded into `peers`:
  - `per-sender` — default for fresh installs. Each new sender becomes its own peer; the seeded peer ID is the `sender_id` sanitized to `[A-Za-z0-9_-]` and truncated to Honcho's 100-char limit.
  - `owner` — default for pre-existing files missing the field (preserves legacy behavior). All unknown senders merge into the owner peer.
- **Auto-seeded, manually overridable.** The plugin only adds entries for senders not already in the map.
- **Adding a mapping after messages exist splits history.** Messages already stored under the original peer stay there; new messages land under the new peer. Remap before the peer accumulates history.

### Multi-Peer Participants

In group chats (Discord, Slack, etc.), the plugin extracts the sender's platform ID from each inbound message and uses it directly as the Honcho peer ID. This gives every participant — humans and any other bots in the room — their own memory and representation in Honcho, rather than attributing all non-agent messages to a single generic peer.

**How it works:**
- The plugin takes the sender from the `senderId` OpenClaw passes with each run, which is set for every inbound message with a known sender — including 1-on-1 DMs on platforms like Telegram, not just group chats. On older OpenClaw releases that don't pass it, the plugin falls back to the `sender_id` in the "Conversation info (untrusted metadata):" block.
- Each distinct sender ID becomes its own Honcho peer (e.g., `U07KX7DG002` becomes the Honcho peer ID directly, sanitized to `[A-Za-z0-9_-]`). You can alias a sender to a friendlier peer ID by editing the [peers file](#peer-mappings).
- The default `owner` peer is used as a fallback when a message has no sender metadata at all (e.g., synthetic/system messages, or channel integrations that don't report a sender), and — on legacy installs whose peers file uses `defaultUnknownPolicy: "owner"` — for any unknown sender. On fresh installs (`per-sender` policy) and platforms like Telegram, even DMs are attributed to the sender's own peer, not `owner`.
- Each OpenClaw agent gets its own Honcho peer (default `agent-{id}`, e.g., `agent-main`).
- All tools (`honcho_context`, `honcho_ask`, etc.) automatically resolve the correct peer for the current session.

Both message *attribution* (capture) and *context injection* (`before_prompt_build`) use the current message's sender, so the right participant peer is used from the very first turn — and on every turn in group chats, even when the speaker changes between turns. Sessions whose channel never reports a sender stay attributed to `owner`.

## How it works

Once installed, the plugin works automatically:

- **Message Observation** — After every AI turn, the user's and the agent's messages are saved to Honcho, with their original timestamps. Tool calls and tool results are not saved. A message over Honcho's 25,000-character limit is saved as `[Part i/N]` chunks, never cut off. Each new Honcho session joins two [scopes](https://docs.honcho.dev): this machine's short hostname and, when the agent's workspace is in a git repository, the repository's name.
- **Sessions** — Each Honcho session is named by OpenClaw's session id, on every surface (CLI, TUI, Telegram, Discord and the rest). `/new`, `/reset`, `/resume` and OpenClaw's daily/idle resets start a new Honcho session (`<sessionId>-r<n>` when OpenClaw resets in place and keeps the id); compaction keeps the current one. Under `session.dmScope: "main"`, where OpenClaw puts every sender's DMs in one session (`agent:<id>:<session.mainKey>`, or `global` under `session.scope: "global"`), each sender gets their own Honcho session (`<sessionId>-<channel>-<senderId>`), so two people DMing the bot never share one. Sessions written by 1.7.0 and earlier keep their messages under their old ids.
- **Never saved** — Cron, heartbeat and internal-system runs, and OpenClaw's active-memory recall runs: none of it is something a person said. There is no setting to save them.
- **Memory in the prompt** — The Honcho directives (how to use memory, which tool to pick) sit in OpenClaw's memory prompt section. In one-on-one chats the person's peer card is added to the system prompt: fetched from Honcho once per session, then re-added from memory on later turns, with no Honcho call per turn. Group chats get no peer card, since it would show one member's memory to everyone. Everything else is recalled on demand with the tools below.
- **Multi-Peer Model** — Honcho maintains separate representations for each participant. Whenever an inbound message carries a sender (group chats, and DMs on platforms like Telegram), that sender gets their own peer, using their platform ID directly as the Honcho peer ID (or aliased via the [peers file](#peer-mappings) if configured). Each OpenClaw agent gets its own Honcho peer (default `agent-{id}`). The default `owner` peer is used as a fallback when a channel reports no sender, and — on legacy installs whose peers file uses `defaultUnknownPolicy: "owner"` — for any unknown sender. **Migration boundary:** historical turns already attributed to `owner` (or to any prior peer ID) are not retroactively re-attributed when the plugin upgrades or when `peers` / `defaultUnknownPolicy` change.
- **Clean Persistence** — Platform metadata (conversation info, sender headers, thread context, forwarded messages) and OpenClaw's runtime envelopes on CLI backends (`OpenClaw runtime context:` blocks, `⟦openclaw:ctx⟧` blocks, delivery hints, exec-completion notices, history-gap notes) are stripped before saving, so only what the person typed is stored. Text another agent routed in (`[Inter-session message] … isUser=false`) is saved under that agent's peer, never the person's. Noise messages (heartbeat acks, cron boilerplate, startup commands) are dropped via configurable pattern filters.

Honcho handles all reasoning and synthesis in the cloud.

## Multi-Agent Support

OpenClaw uses a multi-agent architecture where a primary agent can spawn **subagents** to handle specialized tasks. The Honcho plugin is fully aware of this hierarchy:

- **Automatic Subagent Detection** — When OpenClaw spawns a subagent, the plugin parses the trusted requester session key from the `subagent_spawned` hook to track the parent→child relationship. Each subagent session records its `parentPeerId` in metadata.
- **Parent Peer** — The spawning agent is added to the subagent's Honcho session as a member (`observeMe: false, observeOthers: false`), so the session records the agent tree without the parent's messages being attributed to it.

## Workspace Files

The plugin manages markdown files in your workspace:

| File           | Contents                                               |
| -------------- | ------------------------------------------------------ |
| `SOUL.md`      | Agent profile — OpenClaw's self-model and personality. |
| `IDENTITY.md`  | Static agent identity. Uploaded to the agent peer in Honcho during setup; the local file is not modified. |
| `AGENTS.md`    | Agent capabilities and tool descriptions.              |
| `TOOLS.md`     | Tool definitions and usage instructions for the agent. |
| `BOOTSTRAP.md` | Initial context and instructions for the agent.        |

**Migration:** Legacy files (`USER.md`, `MEMORY.md`, `memory/` directory) are uploaded to Honcho during `openclaw honcho setup`. Originals are preserved in place.

## AI Tools

The plugin provides 5 tools — 3 data retrieval (cheap, no LLM) and 2 interactive (LLM-powered) — plus an opt-in sixth, `honcho_workspace_chat`.

| Tool                     | Type | Description                                                                                     |
| ------------------------ | ---- | ----------------------------------------------------------------------------------------------- |
| `honcho_context`         | Data | User knowledge across all sessions. `detail='card'` for key facts, `'full'` for broad representation. |
| `honcho_search_conclusions` | Data | Semantic vector search over stored conclusions. Returns raw memories ranked by relevance.      |
| `honcho_search_messages`  | Data | Find specific messages across all sessions. Filter by sender (user/agent/all), date, metadata.   |
| `honcho_session`         | Data | Current session history and summary. Supports semantic search within the session.               |
| `honcho_ask`             | Q&A  | Ask Honcho a question about the person, from their own memory. `depth='quick'` for facts, `'thorough'` for synthesis; `scope` (one name or several) limits the answer to those scopes' sessions and needs a workspace-level key. |
| `honcho_workspace_chat`  | Q&A  | Ask Honcho a question about everyone in the workspace. Opt-in via `enableWorkspaceChat`.        |

## CLI Commands

```bash
openclaw honcho setup [--reconfigure]           # Sign in (or set an API key) and migrate legacy files
openclaw honcho status                          # Show current installation and setup state
openclaw honcho ask <question> [-a agent]       # Query Honcho about the user
openclaw honcho search <query> [-k N] [-d D] [-a agent]  # Semantic search over memory (topK, maxDistance)
```

## Keeping tenants apart

If one agent serves several clients, accounts or teams whose memory must not mix, **give them separate workspaces** — `workspaceId` is per plugin entry. Agents can each have their own: see [One Honcho workspace per agent](#one-honcho-workspace-per-agent). (The `recall` boundary settings were removed in 1.8.0.)

## Local File Search (QMD Integration)

OpenClaw exposes its canonical `memory_search` and `memory_get` tools when a
memory backend is configured, and Honcho's named tools work beside them. (Honcho's
own legacy `memory_search` / `memory_get` aliases were removed in 1.8.0.)

### Setup

1. **Install QMD** on your server ([QMD documentation](https://github.com/tobi/qmd))

2. **Configure OpenClaw** to use QMD as the memory backend in `~/.openclaw/openclaw.json`:

```json
{
  "memory": {
    "backend": "qmd",
    "qmd": {
      "limits": {
        "timeoutMs": 120000
      }
    }
  }
}
```

3. **Set up QMD collections** for your files:

```bash
qmd collection add ~/Documents/notes --name notes
qmd update
```

4. **Restart OpenClaw**:

```bash
openclaw gateway restart
```

### Available Tools

When QMD is configured, you get both Honcho and local file tools:

| Tool            | Source | Description                                              |
| --------------- | ------ | -------------------------------------------------------- |
| `honcho_*`      | Honcho | Cross-session memory, user modeling, dialectic reasoning |
| `memory_search` | QMD    | Search local markdown files                              |
| `memory_get`    | QMD    | Retrieve file content                                    |

### Troubleshooting

#### QMD not found by OpenClaw

OpenClaw runs as a systemd service with a different PATH. Create a symlink:

```bash
sudo ln -s ~/.bun/bin/qmd /usr/local/bin/qmd
```

#### Search times out

QMD operations can take a while, especially first-time queries that download ~2GB of models. Increase the timeout in `~/.openclaw/openclaw.json`:

```json
{
  "memory": {
    "qmd": {
      "limits": {
        "timeoutMs": 120000
      }
    }
  }
}
```

The default timeout is 4000ms which depending on your hardware may be too short and cause errors. Setting it to 120000ms (2 minutes) gives QMD enough time. You can verify it's working in the logs:

```
19:09:02 tool start: memory_search
19:09:14 tool end: memory_search   # 12 seconds — within the 120s limit
```

You can also pre-warm QMD to avoid first-run delays:

```bash
qmd query "test"
```

## Known Issues

### Plugin loads but `honcho_*` tools are missing, or nothing lands in Honcho

Run `openclaw plugins inspect openclaw-honcho --runtime` and check `status` and `activationReason`. The plugin needs `plugins.entries.openclaw-honcho.enabled` set to `true` and `hooks.allowConversationAccess` set to `true`; it does not need the memory slot. Fix with `openclaw plugins enable openclaw-honcho`, then `openclaw gateway restart`.

### OpenClaw 2026.4.5: Hooks silently stop firing

OpenClaw 2026.4.5 has a plugin loader bug where reentrant provider snapshot loads during initialization can cause hooks to register into a registry that is later discarded. The result is that `agent_end` (and potentially other hooks) never fire — the plugin appears loaded and no errors are logged, but no sessions are written to Honcho.

**Affected versions:** OpenClaw 2026.4.5 only.

**Symptoms:**
- Plugin logs `Honcho memory plugin loaded` at startup
- No errors in gateway logs
- `honcho_search_messages` returns nothing after the upgrade date
- Honcho queue shows 0 pending (deriver has nothing to process)
- Manual Honcho API calls still work

**Fix:** Update OpenClaw to **2026.4.6 or later**. The upstream fixes landed in the 4.6 changelog:

> Plugins/provider hooks: stop recursive provider snapshot loads from overflowing the stack during plugin initialization. (#61922, #61938, #61946, #61951)

```bash
# Update OpenClaw
npm install -g openclaw@latest
# or
brew upgrade openclaw

# Restart the gateway
openclaw gateway restart
```

**Verified working:** OpenClaw 2026.3.22 through 2026.4.4, and 2026.4.6+.

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, building from source, and contribution guidelines.

## License

[MIT License](./LICENSE)

## Community

- GitHub Issues: [Open an Issue](https://github.com/plastic-labs/honcho/issues)
- Discord: [Join the Community](https://discord.gg/honcho)
- X (Twitter): [Follow @honchodotdev](https://x.com/honchodotdev)
- Blog: [Read about Honcho and Agents](https://blog.plasticlabs.ai)
