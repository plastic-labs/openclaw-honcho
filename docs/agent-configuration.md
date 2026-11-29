# Per-agent Honcho configuration

Use the plugin config's `agents` map, keyed by OpenClaw agent id:

```json
{
  "apiKey": "${HONCHO_API_KEY}",
  "workspaceId": "openclaw",
  "agents": {
    "main": { "workspaceId": "creative", "agentPeerId": "companion" },
    "assistant": { "workspaceId": "private" }
  }
}
```

Overridable fields: `workspaceId`, `apiKey`, `baseUrl`, `timeoutMs`,
`noisePatterns`, `disableDefaultNoisePatterns`, `ownerObserveOthers`,
`crossSessionSearch`, and the optional AI `agentPeerId` (not the human `peerName`).
Missing agents and fields inherit global configuration. Override noise patterns
replace the inherited user patterns; built-in patterns remain unless disabled.
API keys support environment references. Invalid overrides reject configuration;
a failed initialization never retries in the global workspace.

All hooks, tools (including workspace chat and compatibility aliases), memory
runtime reads, and setup file uploads resolve an agent context. With an `agents`
map, missing/conflicting trusted agent identity fails closed; the agent can be
inferred from its OpenClaw session key. Without overrides, legacy default-agent
behavior remains. Tools do not accept workspace or agent selection in arguments.

Clients are deduplicated by workspace, API key, base URL and timeout. Caches,
provenance and initialization state are agent-local. Participant map files retain
the legacy path for the global destination; other destinations use that path
plus a deterministic SHA-256 suffix of base URL and workspace. This also applies
to `OPENCLAW_HONCHO_PEERS_FILE`. Other workspaces do not inherit the old map.
Map configuration is local routing, not server authorization: use separate scoped
API keys where available. Deliberately sharing a workspace deliberately shares its
memory universe; this does not add cross-workspace search permissions.

A subagent's parent is added as observer only when both resolve to the same
destination. Cross-workspace inter-session capture is rejected rather than
creating a foreign agent peer or silently attributing it to the owner. Existing
history is not moved. Configuring an existing AI peer id reuses it; it does not
migrate or rename any peer.

CLI `honcho status`, `ask` and `search` accept `--agent`. Setup attributes
agent files and each agent's USER.md to that agent's destination; manually entered
files use the default agent. Upload manifests include destination and peer id.
Review detected paths before consenting to upload; shared filesystem roots are
not an access-control boundary. No setup or migration is needed for fresh capture.

Explicit context, conclusion and message-search tools now default to `toolScope: "observer"`. Set `toolScope: "workspace"` only to opt into the old global behaviour. `requireAgentMapping: true` disables workspace inheritance for agents without an explicit mapping.
