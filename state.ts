/**
 * Shared mutable state for the Honcho memory plugin.
 * Follows the dependency-injection pattern: createPluginState() returns a
 * PluginState object that gets passed to every module.
 */

import { existsSync } from "node:fs";
import * as path from "node:path";
import { Honcho, type Peer } from "@honcho-ai/sdk";
import { ensureFreshCredential, migrateHost, saveHost } from "@honcho-ai/harness-plugin-core";
import { createHonchoClient, setClientApiKey } from "./honcho-client.js";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { MemoryPausedError, agentFolder, firstReport, type AgentFolder } from "./agent-folder.js";
import { agentIdOfSessionKey } from "./helpers.js";
import { CLI_SIGN_IN_NOTICE, HOST, LEGACY_READER, honchoConfigSchema, sharedConfigPath, type HonchoConfig } from "./config.js";
import { SessionAliases, honchoSessionName, type SessionNameContext } from "./session-name.js";
import {
  PeersPersister,
  loadPeersFileSync,
  resolvePeersFilePath,
  resolveParticipantPeerId,
} from "./peers.js";

export const OWNER_ID = "owner"; // default for `peerName`
export const LEGACY_PEER_ID = "openclaw";

export const HONCHO_CLOUD_HOSTNAME = "api.honcho.dev";

/**
 * True when the base URL points at the managed Honcho cloud
 * (api.honcho.dev). The cloud is the only deployment that requires an API
 * key; any other base URL — localhost or a custom self-hosted domain — is
 * treated as self-hosted.
 */
export function isManagedHonchoCloud(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === HONCHO_CLOUD_HOSTNAME;
  } catch {
    return false;
  }
}

export type TurnProvenance = {
  kind?: string;
  sourceSessionKey?: string;
};

/** Who issued a tool call, as OpenClaw's trusted tool context reports it (never tool args). */
export type ToolRequester = {
  requesterSenderId?: string;
  senderIsOwner?: boolean;
};

/** Which agent a hook or tool call runs as. */
export type AgentRef = { agentId?: string; sessionKey?: string };

/** Memory in one Honcho workspace. Agents share one unless a folder config says otherwise (`forAgent`). */
export type PluginState = {
  honcho: Honcho;
  /** `workspaceId` is this state's; the rest is the same everywhere. */
  cfg: HonchoConfig;
  /** The state for the workspace this agent's memory lives in. Throws `MemoryPausedError` when its folder config is broken. */
  forAgent: (ref: AgentRef) => PluginState;
  /** The agent's own `.honcho/config.json`, or null. */
  agentFolder: (agentId: string) => AgentFolder | null;
  /** Cache of resolved participant peers, keyed by channel peer ID (or OWNER_ID for default).
   * "Participant" intentionally generalizes over humans AND non-agent bots/agents in group
   * chats — anyone in the conversation who isn't the local OpenClaw agent peer. */
  participantPeers: Map<string, Peer>;
  agentPeers: Map<string, Peer>;
  agentPeerMap: Record<string, string>;
  /** ctx.inputProvenance seen at before_prompt_build; absent from the agent_end ctx. */
  turnProvenance: Map<string, TurnProvenance>;
  lastAgentModel?: string;
  initialized: boolean;
  api: OpenClawPluginApi;
  /** Refresh an OAuth token near expiry, then initialize once. Call before every batch of Honcho requests. */
  ensureInitialized: () => Promise<void>;
  getAgentPeer: (agentId?: string) => Promise<Peer>;
  /** sessionIds compaction rotated → the conversation's first sessionId. */
  sessionAliases: SessionAliases;
  /** The Honcho session id for a hook or tool call (see session-name.ts). */
  sessionName: (ctx: SessionNameContext) => string;
  /** Sender_id → Honcho peer_id map, backed by ~/.honcho/openclaw-peers.json.
   * Unknown senders are auto-seeded to OWNER_ID; the user hand-edits the file
   * to split specific senders off to their own peer IDs. */
  peersPersister: PeersPersister;
  /** Resolve a participant peer by channel peer ID. Returns default "owner" peer if no ID given. */
  getParticipantPeer: (channelPeerId?: string) => Promise<Peer>;
  /** Resolve the participant peer for a session by reading participantSenderId from session metadata.
   * Falls back to default "owner" peer if no metadata found. */
  resolveSessionParticipantPeer: (sessionKey: string) => Promise<Peer>;
  /** The participant a tool call reads: the requester OpenClaw names in the tool context,
   * never a model-supplied id. Tools are self-only. */
  resolveToolParticipantPeer: (requester: ToolRequester, sessionKey: string) => Promise<Peer>;
  /** Returns true if the given honcho peer ID belongs to a known participant peer. */
  isParticipantPeerId: (peerId: string) => boolean;
  resolveDefaultAgentId: () => string;
};

/** Logged once per process: register() runs once per workspace. */
let loggedStartupNotes = false;

/** Refresh again this long before an OAuth access token expires. */
const REFRESH_AHEAD_S = 120;

export function createPluginState(api: OpenClawPluginApi): PluginState {
  const cfg = honchoConfigSchema.parse(api.pluginConfig);

  const selfHosted = !isManagedHonchoCloud(cfg.baseUrl);
  const sharedPath = sharedConfigPath();

  if (!loggedStartupNotes) {
    loggedStartupNotes = true;
    for (const note of cfg.deprecations) api.logger.warn(`[honcho] ${note}`);
    if (!cfg.apiKey && !selfHosted) {
      api.logger.warn(
        cfg.cliSignInOnly
          ? `openclaw-honcho: ${CLI_SIGN_IN_NOTICE}`
          : "openclaw-honcho: not signed in. Run `openclaw honcho setup` to sign in, or set apiKey in the plugin config or HONCHO_API_KEY."
      );
    }
    if (cfg.envTransfers.length) {
      // Old env names, copied once into hosts.openclaw (creating the file if
      // needed). saveHost also applies the 1.7.0 migration below.
      const patch = Object.fromEntries(cfg.envTransfers.map((t) => [t.field, t.value]));
      void saveHost(sharedPath, HOST, patch, LEGACY_READER)
        .then(() => {
          const moved = cfg.envTransfers.map((t) => `${t.old}=${t.value} → hosts.${HOST}.${t.field}`).join(", ");
          const names = cfg.envTransfers.map((t) => t.old).join(", ");
          api.logger.info(
            `[honcho] Moved your Honcho settings into hosts.${HOST} in ${sharedPath}: ${moved}. ` +
              `${names} is no longer read; you can delete it.`,
          );
        })
        .catch((error) => api.logger.warn(`[honcho] could not save your settings to ${sharedPath}: ${error}`));
    } else if (existsSync(sharedPath)) {
      // Copy what 1.7.0 used (the `owner` peer) into hosts.openclaw, once. Only
      // when the shared file exists: reading already resolves the same values.
      void migrateHost(sharedPath, HOST, [], LEGACY_READER)
        .then((changed) => {
          if (changed.length) api.logger.info(`[honcho] Moved your Honcho settings into hosts.${HOST} in ${sharedPath}.`);
        })
        .catch((error) => api.logger.debug?.(`[honcho] config migration skipped: ${error}`));
    }
  }

  // One state per Honcho workspace, built when an agent first needs it.
  const states = new Map<string, PluginState>();

  // OAuth access tokens expire; a gateway outlives them. Refresh shortly before.
  let tokenExpiresAt = 0;
  let warnedReauth = false;
  async function refreshCredential(): Promise<void> {
    if (cfg.credentialSource !== "oauth") return;
    if (tokenExpiresAt - Date.now() / 1000 > REFRESH_AHEAD_S) return;
    const cred = await ensureFreshCredential({
      host: HOST,
      baseUrl: cfg.baseUrl,
      path: sharedPath,
      legacy: LEGACY_READER,
    }).catch(() => null);
    if (!cred) return;
    tokenExpiresAt = cred.expiresAt ?? 0;
    if (cred.token !== cfg.apiKey) {
      cfg.apiKey = cred.token;
      for (const s of states.values()) {
        s.cfg.apiKey = cred.token;
        setClientApiKey(s.honcho, cred.token);
      }
    }
    if (cred.reauthRequired && !warnedReauth) {
      warnedReauth = true;
      api.logger.warn("[honcho] Your Honcho sign-in has expired. Run `openclaw honcho setup` to sign in again.");
    }
  }

  const peersFilePath = resolvePeersFilePath();
  const sessionAliases = new SessionAliases(
    path.join(path.dirname(peersFilePath), "openclaw-session-aliases.json"),
  );
  const peersPersister = new PeersPersister(
    peersFilePath,
    loadPeersFileSync(peersFilePath),
  );

  const turnProvenance = new Map<string, TurnProvenance>();

  function resolveDefaultAgentId(): string {
    const agents = api.config?.agents?.list;
    if (!Array.isArray(agents) || agents.length === 0) return "main";
    const defaultAgent = agents.find((a: { default?: boolean }) => a?.default) ?? agents[0];
    return (defaultAgent?.id ?? "main").toLowerCase().trim() || "main";
  }

  /** The agent's configured folder, by id: a sandboxed run's own directory can be a copy. */
  function folderOf(agentId: string): AgentFolder | null {
    const resolveDir = api.runtime?.agent?.resolveAgentWorkspaceDir;
    if (!resolveDir) return null;
    return agentFolder(resolveDir(api.config, agentId), cfg.peerName);
  }

  function forAgent(ref: AgentRef): PluginState {
    const id = (ref.agentId || agentIdOfSessionKey(ref.sessionKey) || resolveDefaultAgentId()).toLowerCase().trim();
    const folder = folderOf(id);
    if (!folder) return stateFor(cfg.workspaceId);
    const paused = folder.problem ? new MemoryPausedError(id, folder.problem) : null;
    if (firstReport(id)) {
      if (paused) api.logger.warn(`[honcho] ${paused.message}`);
      else {
        const uses = `workspace "${folder.workspace ?? cfg.workspaceId}"${folder.aiPeer ? `, AI peer "${folder.aiPeer}"` : ""}`;
        api.logger.info(`[honcho] Agent "${id}" uses ${uses} (${folder.path}).`);
        if (folder.ignored.length) {
          api.logger.warn(
            `[honcho] ${folder.path}: ${folder.ignored.join(", ")} ignored. An agent's folder can only set workspace and aiPeer.`,
          );
        }
      }
    }
    if (paused) throw paused;
    return stateFor(folder.workspace ?? cfg.workspaceId);
  }

  function stateFor(workspaceId: string): PluginState {
    let state = states.get(workspaceId);
    if (!state) {
      state = createWorkspaceState({ ...cfg, workspaceId }, workspaceId === cfg.workspaceId);
      states.set(workspaceId, state);
    }
    return state;
  }

  return stateFor(cfg.workspaceId);

  function createWorkspaceState(cfg: HonchoConfig, isDefault: boolean): PluginState {
    const honcho = createHonchoClient({
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      workspaceId: cfg.workspaceId,
    });

    // Promise-based init lock to prevent concurrent ensureInitialized() races.
    // Without this, two concurrent hooks entering init simultaneously can corrupt
    // workspace metadata. Errors propagate to all waiters.
    let initPromise: Promise<void> | null = null;

    const state: PluginState = {
      honcho,
      cfg,
      forAgent,
      agentFolder: folderOf,
      participantPeers: new Map<string, Peer>(),
      agentPeers: new Map<string, Peer>(),
      agentPeerMap: {},
      turnProvenance,
      initialized: false,
      api,
      peersPersister,
      sessionAliases,
      // Read per call: OpenClaw's `session` config names the shared key (mainKey, global scope).
      sessionName: (ctx) => honchoSessionName(ctx, sessionAliases.baseOf, resolveDefaultAgentId, api.config?.session),
      ensureInitialized,
      getAgentPeer,
      getParticipantPeer,
      resolveSessionParticipantPeer,
      resolveToolParticipantPeer,
      isParticipantPeerId,
      resolveDefaultAgentId,
    };

    async function ensureInitialized(): Promise<void> {
      await refreshCredential();
      if (state.initialized) return;
      if (initPromise) return initPromise;
      initPromise = doInit();
      try {
        await initPromise;
      } catch (err) {
        // Reset so next caller retries instead of getting a stale rejection.
        initPromise = null;
        throw err;
      }
    }

    async function doInit(): Promise<void> {

      const wsMeta = await honcho.getMetadata();
      state.agentPeerMap = (wsMeta.agentPeerMap as Record<string, string>) ?? {};

      // The default agent's peer is seeded where it lives by default, not in another agent's own workspace.
      const defaultId = resolveDefaultAgentId();
      if (isDefault && Object.keys(state.agentPeerMap).length === 0) {
        state.agentPeerMap[defaultId] = `agent-${defaultId}`;
        await honcho.setMetadata({ ...wsMeta, agentPeerMap: state.agentPeerMap });
      } else if (isDefault && Object.values(state.agentPeerMap).includes(LEGACY_PEER_ID) && !state.agentPeerMap[defaultId]) {
        state.agentPeerMap[defaultId] = LEGACY_PEER_ID;
        await honcho.setMetadata({ ...wsMeta, agentPeerMap: state.agentPeerMap });
      }

      // Create default "owner" peer
      const defaultPeer = await honcho.peer(cfg.peerName, { metadata: {} });
      state.participantPeers.set(cfg.peerName, defaultPeer);

      state.initialized = true;
    }

    async function ensureOwnerPeer(): Promise<Peer> {
      let peer = state.participantPeers.get(cfg.peerName);
      if (peer) return peer;
      peer = await honcho.peer(cfg.peerName, { metadata: {} });
      state.participantPeers.set(cfg.peerName, peer);
      return peer;
    }

    async function getParticipantPeer(channelPeerId?: string): Promise<Peer> {
      if (!channelPeerId) return ensureOwnerPeer();

      // Known senders resolve via the peers file. Unknown senders auto-seed
      // per the persister's defaultUnknownPolicy: legacy installs merge into
      // the owner peer; fresh installs mint a distinct participant-<sanitized> peer.
      let peer = state.participantPeers.get(channelPeerId);
      if (peer) return peer;

      const wasInFile = channelPeerId in peersPersister.peers;
      const resolvedPeerId = resolveParticipantPeerId(channelPeerId, peersPersister, cfg.peerName);
      const autoSeeded = !wasInFile && resolvedPeerId !== cfg.peerName;

      if (resolvedPeerId === cfg.peerName) {
        peer = await ensureOwnerPeer();
      } else {
        const metadata: Record<string, unknown> = { channelPeerId };
        if (autoSeeded) metadata.autoSeeded = true;
        peer = await honcho.peer(resolvedPeerId, { metadata });
      }
      state.participantPeers.set(channelPeerId, peer);
      return peer;
    }

    async function resolveSessionParticipantPeer(sessionKey: string): Promise<Peer> {
      const session = await honcho.session(sessionKey);
      const meta = await session.getMetadata();
      if (meta && typeof meta === "object") {
        const senderId = (meta as Record<string, unknown>).participantSenderId;
        if (typeof senderId === "string" && senderId.length > 0) {
          return await getParticipantPeer(senderId);
        }
      }
      return await getParticipantPeer();
    }

    async function resolveToolParticipantPeer(requester: ToolRequester, sessionKey: string): Promise<Peer> {
      // Session metadata names whoever capture saw last, which in a shared
      // session is often not the person asking. The tool context names the
      // requester for this run, the same sender capture will attribute it to.
      const senderId = requester.requesterSenderId?.trim();
      if (senderId) return getParticipantPeer(senderId);
      // Operator turns (TUI, Control UI) carry no sender id; capture files them
      // under the owner peer, so read them back from there.
      if (requester.senderIsOwner === true) return getParticipantPeer();
      // Hosts that report neither: the last captured sender is the best guess.
      return resolveSessionParticipantPeer(sessionKey);
    }

    function isParticipantPeerId(peerId: string): boolean {
      if (peerId === cfg.peerName) return true;
      // Check if this peer ID is a known participant peer
      for (const [, peer] of state.participantPeers) {
        if (peer.id === peerId) return true;
      }
      return false;
    }

    async function getAgentPeer(agentId?: string): Promise<Peer> {
      const id = (agentId || resolveDefaultAgentId()).toLowerCase().trim() || "main";

      let peer = state.agentPeers.get(id);
      if (peer) return peer;

      // Named by the agent's folder. Not recorded in the workspace, so removing the file undoes it.
      const named = folderOf(id)?.aiPeer;
      if (named) {
        peer = await honcho.peer(named);
        state.agentPeers.set(id, peer);
        return peer;
      }

      let peerId = state.agentPeerMap[id];

      if (!peerId) {
        const allPeers = await honcho.peers();
        for await (const p of allPeers) {
          if (p.id === cfg.peerName) continue;
          const meta = await p.getMetadata();
          if (meta?.agentId === id) {
            peerId = p.id;
            api.logger.info(`[honcho] Recovered peer "${peerId}" for renamed agent "${id}"`);
            break;
          }
        }
      }

      if (!peerId) {
        peerId = `agent-${id}`;
      }

      if (state.agentPeerMap[id] !== peerId) {
        state.agentPeerMap[id] = peerId;
        const wsMeta = await honcho.getMetadata();
        await honcho.setMetadata({ ...wsMeta, agentPeerMap: state.agentPeerMap });
      }

      peer = await honcho.peer(peerId);
      state.agentPeers.set(id, peer);

      const existingMeta = await peer.getMetadata();
      if (existingMeta.agentId !== id) {
        await peer.setMetadata({ ...existingMeta, agentId: id });
      }

      return peer;
    }

    return state;
  }
}
