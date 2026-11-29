/**
 * Shared mutable state for the Honcho memory plugin.
 * Follows the dependency-injection pattern: createPluginState() returns a
 * PluginState object that gets passed to every module.
 */

import { Honcho, type Peer } from "@honcho-ai/sdk";
import { createHash } from "node:crypto";
import { createHonchoClient } from "./honcho-client.js";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { honchoConfigSchema, resolveForAgent, type HonchoConfig } from "./config.js";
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

export type PluginState = {
  getAgentContext: (agentId?: string, sessionKey?: string) => PluginState;
  honcho: Honcho;
  cfg: HonchoConfig;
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
  ensureInitialized: () => Promise<void>;
  getAgentPeer: (agentId?: string) => Promise<Peer>;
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

export function createPluginState(api: OpenClawPluginApi): PluginState {
  const baseConfig = honchoConfigSchema.parse(api.pluginConfig);
  const clients = new Map<string, Honcho>();
  const contexts = new Map<string, PluginState>();
  const metadataWrites = new Map<string, Promise<unknown>>();
  const root = createContext(baseConfig);
  return root;

  function getAgentContext(agentId?: string, sessionKey?: string): PluginState {
    const sessionAgent = /^agent:([^:]+):/.exec(sessionKey ?? "")?.[1];
    const id = (agentId ?? sessionAgent ?? (baseConfig.agents || baseConfig.requireAgentMapping ? undefined : root.resolveDefaultAgentId()))?.toLowerCase().trim();
    if (!id || !/^[a-z0-9_-]+$/.test(id) || (sessionAgent && sessionAgent !== id)) {
      throw new Error("Cannot resolve Honcho workspace: missing or conflicting agent identity");
    }
    if (!baseConfig.agents && !baseConfig.agentPeerId && !baseConfig.requireAgentMapping) return root;
    let context = contexts.get(id);
    if (!context) {
      context = createContext(resolveForAgent(baseConfig, id), id);
      contexts.set(id, context);
    }
    return context;
  }

  function createContext(resolved: HonchoConfig, contextAgentId?: string): PluginState {
    const cfg = resolved;

    const selfHosted = !isManagedHonchoCloud(cfg.baseUrl);

    if (!cfg.apiKey && !selfHosted) {
      api.logger.warn(
        "openclaw-honcho: No API key configured. Set apiKey in plugin config, HONCHO_API_KEY, or apiKey in ~/.honcho/config.json."
      );
    }

    function getHoncho(): Honcho {
      const clientKey = JSON.stringify([cfg.workspaceId, cfg.apiKey, cfg.baseUrl, cfg.timeoutMs]);
      let client = clients.get(clientKey);
      if (!client) {
        client = createHonchoClient({
          apiKey: cfg.apiKey,
          baseUrl: cfg.baseUrl,
          workspaceId: cfg.workspaceId,
          timeoutMs: cfg.timeoutMs,
        });
        clients.set(clientKey, client);
      }
      return client;
    }

    const basePeersPath = resolvePeersFilePath();
    // Keep the legacy file only for the unchanged global destination. Never seed
    // another workspace from its participant mappings.
    const peersFilePath = cfg.workspaceId === baseConfig.workspaceId && cfg.baseUrl === baseConfig.baseUrl
      ? basePeersPath
      : basePeersPath + "." + createHash("sha256").update(JSON.stringify([cfg.baseUrl, cfg.workspaceId])).digest("hex").slice(0, 16);
    const peersPersister = new PeersPersister(
      peersFilePath,
      loadPeersFileSync(peersFilePath),
    );

    // Promise-based init lock to prevent concurrent ensureInitialized() races.
    // Without this, two concurrent hooks entering init simultaneously can corrupt
    // workspace metadata. Errors propagate to all waiters.
    let initPromise: Promise<void> | null = null;

    const state: PluginState = {
      getAgentContext,
      get honcho() { return getHoncho(); },
      cfg,
      participantPeers: new Map<string, Peer>(),
      agentPeers: new Map<string, Peer>(),
      agentPeerMap: {},
      turnProvenance: new Map<string, TurnProvenance>(),
      initialized: false,
      api,
      peersPersister,
      ensureInitialized,
      getAgentPeer,
      getParticipantPeer,
      resolveSessionParticipantPeer,
      resolveToolParticipantPeer,
      isParticipantPeerId,
      resolveDefaultAgentId,
    };

    function resolveDefaultAgentId(): string {
      if (contextAgentId) return contextAgentId;
      const agents = api.config?.agents?.list;
      if (!Array.isArray(agents) || agents.length === 0) return "main";
      const defaultAgent = agents.find((a: { default?: boolean }) => a?.default) ?? agents[0];
      return (defaultAgent?.id ?? "main").toLowerCase().trim() || "main";
    }

    async function ensureInitialized(): Promise<void> {
      if (!contextAgentId && (cfg.agents || cfg.requireAgentMapping)) throw new Error("Resolve an agent context before using Honcho");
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

      const wsMeta = await state.honcho.getMetadata();
      state.agentPeerMap = (wsMeta.agentPeerMap as Record<string, string>) ?? {};

      const defaultId = resolveDefaultAgentId();
      if (Object.keys(state.agentPeerMap).length === 0) {
        state.agentPeerMap[defaultId] = cfg.agentPeerId ?? `agent-${defaultId}`;
        await saveAgentMapping(defaultId, state.agentPeerMap[defaultId]);
      } else if (Object.values(state.agentPeerMap).includes(LEGACY_PEER_ID) && !state.agentPeerMap[defaultId]) {
        state.agentPeerMap[defaultId] = LEGACY_PEER_ID;
        await saveAgentMapping(defaultId, state.agentPeerMap[defaultId]);
      }

      // Create default "owner" peer
      const defaultPeer = await state.honcho.peer(cfg.peerName, { metadata: {} });
      state.participantPeers.set(cfg.peerName, defaultPeer);

      state.initialized = true;
    }

    async function saveAgentMapping(id: string, peerId: string): Promise<void> {
      const destination = JSON.stringify([cfg.baseUrl, cfg.workspaceId]);
      const previous = metadataWrites.get(destination) ?? Promise.resolve();
      const write = previous.catch(() => undefined).then(async () => {
        const metadata = await state.honcho.getMetadata();
        const map = { ...(metadata.agentPeerMap as Record<string, string>), [id]: peerId };
        await state.honcho.setMetadata({ ...metadata, agentPeerMap: map });
        state.agentPeerMap = map;
      });
      metadataWrites.set(destination, write);
      await write;
    }

    async function ensureOwnerPeer(): Promise<Peer> {
      let peer = state.participantPeers.get(cfg.peerName);
      if (peer) return peer;
      peer = await state.honcho.peer(cfg.peerName, { metadata: {} });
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
        peer = await state.honcho.peer(resolvedPeerId, { metadata });
      }
      state.participantPeers.set(channelPeerId, peer);
      return peer;
    }

    async function resolveSessionParticipantPeer(sessionKey: string): Promise<Peer> {
      const session = await state.honcho.session(sessionKey);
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
      if (contextAgentId && id !== contextAgentId) {
        const other = resolveForAgent(root.cfg, id);
        if (other.workspaceId !== cfg.workspaceId || other.baseUrl !== cfg.baseUrl || other.apiKey !== cfg.apiKey) {
          throw new Error("Cannot resolve another agent peer across Honcho workspaces");
        }
      }

      let peer = state.agentPeers.get(id);
      if (peer) return peer;

      const peerConfig = contextAgentId ? resolveForAgent(baseConfig, id) : cfg;
      let peerId = peerConfig.agentPeerId ?? state.agentPeerMap[id];

      if (!peerId) {
        const allPeers = await state.honcho.peers();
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
        await saveAgentMapping(id, peerId);
      }

      peer = await state.honcho.peer(peerId);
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
