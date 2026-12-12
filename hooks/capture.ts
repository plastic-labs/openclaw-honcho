// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { PluginState } from "../state.js";
import {
  classifySession,
  isSubagentSession,
  isMemoryRecallRun,
  isSystemRun,
  normalizeSessionKey,
  extractMessages,
  extractSenderId,
  getRawContent,
  parseInterSessionRelay,
  agentIdOfSessionKey,
  sessionScopes,
} from "../helpers.js";
import type { Peer } from "@honcho-ai/sdk";
import { hookSessionContext, provenanceKey, subagentSessionName } from "../session-name.js";
import { isExternalSubagentTurn, resolveTurnProvenance } from "../provenance.js";
import { clearInitialSubagentSpawn, initialSubagentSpawn } from "./subagent.js";

const SUBAGENT_RELAY_ID = "openclaw-subagent-relay";

/** Session metadata mark: every member observes only itself (1.8.0). */
export const PEER_OBSERVATION = "own";

type SessionWithPeers = {
  peers(): Promise<Array<{ id: string }>>;
  getPeerConfiguration(peer: string): Promise<{ observeMe?: boolean | null; observeOthers?: boolean | null }>;
  setPeerConfiguration(peer: string, config: { observeMe?: boolean; observeOthers?: boolean }): Promise<void>;
};

/** Set observeOthers false for every member of a session that still has it on. */
export async function stopObservingOthers(session: unknown): Promise<string[]> {
  const s = session as SessionWithPeers;
  const changed: string[] = [];
  for (const peer of await s.peers()) {
    const cfg = await s.getPeerConfiguration(peer.id);
    if (cfg.observeOthers) {
      await s.setPeerConfiguration(peer.id, { observeMe: cfg.observeMe ?? true, observeOthers: false });
      changed.push(peer.id);
    }
  }
  return changed;
}

/**
 * Save the current turn: the last user-role message and everything after it.
 *
 * `agent_end` delivers the whole in-memory transcript, so the turn boundary is
 * derived from the array itself rather than from a persisted cursor. Anything
 * before the trailing user message was either saved by its own turn or came
 * from a turn that never finished, and is not revisited.
 *
 * Returns the number of messages saved. Exported for testability.
 */
/**
 * Per process: whether scope joins are off, and whether the failure was logged.
 * A key that can't join scopes (anything below workspace level) can't for any
 * session, so after a 401/403 the join isn't tried again until restart.
 */
const scopeJoin = { disabled: false, warned: false };

/** Tests only: forget a previous scope-join failure. */
export function resetScopeJoinForTest(): void {
  scopeJoin.disabled = false;
  scopeJoin.warned = false;
}

function warnScopeJoinFailed(api: OpenClawPluginApi, error: unknown): void {
  const status = (error as { status?: unknown } | null)?.status;
  const denied = status === 401 || status === 403;
  if (denied) scopeJoin.disabled = true;
  if (scopeJoin.warned) return;
  scopeJoin.warned = true;
  const reason = error instanceof Error ? error.message : String(error);
  api.logger.warn(
    denied
      ? `[honcho] Sessions won't join repo/host scopes: Honcho refused (${reason}). Joining scopes needs a workspace-level key; messages are still saved.`
      : `[honcho] Couldn't add this session to its repo/host scopes (${reason}); messages are still saved.`,
  );
}

type CaptureContext = {
  sessionKey?: string;
  agentId?: string;
  sessionId?: string;
  runId?: string;
  messageProvider?: string;
  /** Sender for this run (PluginHookAgentContext). */
  senderId?: string;
  trigger?: string;
  inputProvenance?: unknown;
  /** The agent's workspace directory; its git repo names a scope. */
  workspaceDir?: string;
};

async function saveMachineTurn(
  state: PluginState,
  turn: unknown[],
  ctx: CaptureContext,
  agentId: string,
  parentId?: string,
): Promise<number> {
  await state.ensureInitialized();
  const isHumanPeer = (id: string) => state.isParticipantPeerId(id);
  const getRelay = async () => isHumanPeer(SUBAGENT_RELAY_ID) ? undefined : state.honcho.peer(SUBAGENT_RELAY_ID);
  const configuredChild = await state.getAgentPeer(agentId);
  const childPeer = isHumanPeer(configuredChild.id) ? undefined : configuredChild;
  const configuredParent = parentId && parentId !== agentId.trim().toLowerCase() && childPeer
    ? await state.getAgentPeer(parentId)
    : undefined;
  const parentPeer = configuredParent && configuredParent.id !== childPeer?.id && !isHumanPeer(configuredParent.id)
    ? configuredParent
    : undefined;
  const taskPeer = parentPeer ?? await getRelay();
  if (!taskPeer || isHumanPeer(taskPeer.id)) return 0;
  const resultPeer = childPeer ?? taskPeer;

  // The child provenance path, not a transcript header, controls attribution.
  const extracted = extractMessages(
    turn, taskPeer, resultPeer, state.cfg.noisePatterns, undefined, () => undefined, () => taskPeer, true,
  );
  if (extracted.length === 0) return 0;

  const session = await state.honcho.session(subagentSessionName(ctx, state.sessionAliases.baseOf));
  const peerConfigs: Array<[string, { observeMe: boolean; observeOthers: boolean }]> = [
    [taskPeer.id, { observeMe: false, observeOthers: false }],
  ];
  if (resultPeer.id !== taskPeer.id) peerConfigs.push([resultPeer.id, { observeMe: true, observeOthers: false }]);
  await session.addPeers(peerConfigs);
  for (let i = 0; i < extracted.length; i += 100) {
    await session.addMessages(extracted.slice(i, i + 100));
  }
  await session.setMetadata({
    agentId,
    openclawSessionKey: normalizeSessionKey(ctx.sessionKey),
    sessionClass: "subagent",
    isSubagent: true,
    ...(parentPeer ? { parentPeerId: parentPeer.id } : {}),
    ...(ctx.sessionId ? { openclawSessionId: state.sessionAliases.rootOf(ctx.sessionId), lastSessionId: ctx.sessionId } : {}),
    peerObservation: PEER_OBSERVATION,
  });
  return extracted.length;
}

export async function flushMessages(
  api: OpenClawPluginApi,
  state: PluginState,
  messages: unknown[],
  ctx: CaptureContext,
): Promise<number> {
  if (!messages?.length) return 0;

  let turnStart = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Record<string, unknown> | null;
    if (m && typeof m === "object" && m.role === "user") {
      turnStart = i;
      break;
    }
  }
  if (turnStart < 0) return 0;
  const turn = messages.slice(turnStart);

  const agentId = ctx.agentId ?? state.resolveDefaultAgentId();
  const openclawSessionKey = normalizeSessionKey(ctx.sessionKey);
  const sessionClass = classifySession(openclawSessionKey);
  const isSubagent = isSubagentSession(ctx);
  const provenance = resolveTurnProvenance(ctx, turn[0], state.turnProvenance);

  // Cron, heartbeat and internal-system runs are machine text the user never wrote.
  if (isSystemRun({ sessionKey: ctx.sessionKey, trigger: ctx.trigger }, provenance?.kind)) return 0;
  // Active-memory recall prompts are lookups, never a participant speaking (#161).
  if (isMemoryRecallRun(ctx)) return 0;
  if (isSubagent && !isExternalSubagentTurn(ctx, provenance)) {
    return saveMachineTurn(state, turn, ctx, agentId, initialSubagentSpawn(ctx)?.parentAgentId);
  }

  await state.ensureInitialized();
  const agentPeer = await state.getAgentPeer(agentId);
  if (isSubagent && state.isParticipantPeerId(agentPeer.id)) return 0;

  // Sender of the turn's user message: the run's ctx.senderId, the inline
  // block on pre-2026.8 hosts, or — for sessions_send — the sending agent (#35).
  const sourceAgentId =
    provenance?.kind === "inter_session"
      ? /^agent:([^:]+)/.exec(provenance.sourceSessionKey ?? "")?.[1]?.toLowerCase()
      : undefined;
  const sourceAgentPeer = sourceAgentId ? await state.getAgentPeer(sourceAgentId) : null;
  const senderId =
    (typeof ctx.senderId === "string" && ctx.senderId.length > 0 ? ctx.senderId : undefined) ??
    extractSenderId(getRawContent(turn[0]));
  // Named by OpenClaw's sessionId; senders on the shared DM key get their own (session-name.ts).
  const sessionKey = state.sessionName(hookSessionContext({ ...ctx, agentId }, senderId));

  const participantPeer = sourceAgentPeer ?? (await state.getParticipantPeer(senderId));

  // Relays from another agent's session (CLI runs carry only the text header):
  // filed under that agent's peer, never the human's (#171).
  const relayPeers = new Map<string, Peer>();
  for (const m of turn) {
    if ((m as { role?: unknown })?.role !== "user") continue;
    const relay = parseInterSessionRelay(getRawContent(m));
    const relayAgent = relay && !relay.isUser ? agentIdOfSessionKey(relay.sourceSession) : undefined;
    if (relayAgent && !relayPeers.has(relayAgent)) relayPeers.set(relayAgent, await state.getAgentPeer(relayAgent));
  }

  const extracted = extractMessages(
    turn,
    participantPeer,
    agentPeer,
    state.cfg.noisePatterns,
    undefined,
    () => senderId,
    (relay) => {
      const id = agentIdOfSessionKey(relay.sourceSession);
      return id ? relayPeers.get(id) : undefined;
    },
  );
  if (extracted.length === 0) return 0;

  let session = await state.honcho.session(sessionKey);
  const meta = await session.getMetadata();
  const existingMeta: Record<string, unknown> =
    meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
  // First capture: join the repo and hostname scopes while the session is empty.
  // Best effort: a key below workspace level can't join scopes (401), and that
  // must never stop the messages below from being saved.
  if (!existingMeta.openclawSessionKey && !scopeJoin.disabled) {
    const scopes = await sessionScopes(ctx.workspaceDir);
    if (scopes.length) {
      try {
        session = await state.honcho.session(sessionKey, { scopes });
      } catch (error) {
        warnScopeJoinFailed(api, error);
      }
    }
  }

  // Every peer is reasoned about from its own messages; nobody models anyone else.
  const own = { observeMe: true, observeOthers: false };
  const peerConfigs: Array<[string, { observeMe: boolean; observeOthers: boolean }]> = [
    [state.cfg.peerName, own],
    [agentPeer.id, own],
  ];
  for (const peer of [participantPeer, ...relayPeers.values()]) {
    if (!peerConfigs.some(([id]) => id === peer.id)) peerConfigs.push([peer.id, own]);
  }
  await session.addPeers(peerConfigs);
  // addPeers leaves an existing member's flags alone, so a session 1.7.0 or earlier saved to
  // keeps its agent observing everyone. Turn that off once, for every member.
  if (existingMeta.openclawSessionKey && existingMeta.peerObservation !== PEER_OBSERVATION) {
    await stopObservingOthers(session);
  }

  // Honcho rejects >100 messages per request.
  for (let i = 0; i < extracted.length; i += 100) {
    await session.addMessages(extracted.slice(i, i + 100));
  }

  await session.setMetadata({
    ...existingMeta,
    agentId,
    openclawSessionKey,
    sessionClass,
    ...(ctx.messageProvider ? { messageProvider: ctx.messageProvider } : {}),
    ...(ctx.sessionId ? { openclawSessionId: state.sessionAliases.rootOf(ctx.sessionId), lastSessionId: ctx.sessionId } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    peerObservation: PEER_OBSERVATION,
    // Last human sender; tools use it to resolve the session's participant peer.
    ...(senderId && !sourceAgentPeer ? { participantSenderId: senderId } : {}),
  });

  return extracted.length;
}

export function registerCaptureHook(api: OpenClawPluginApi, state: PluginState): void {
  api.on("agent_end", async (event, ctx) => {
    const run = { ...ctx, runId: event.runId ?? ctx.runId };
    try {
      if (!event.success || !event.messages?.length) return;
      await flushMessages(api, state, event.messages, run);
    } catch (error) {
      api.logger.error(`[honcho] Failed to save messages to Honcho: ${error}`);
      if (error instanceof Error) {
        api.logger.error(`[honcho] Stack: ${error.stack}`);
        const anyError = error as unknown as Record<string, unknown>;
        if (anyError.status) api.logger.error(`[honcho] Status: ${anyError.status}`);
        if (anyError.body) api.logger.error(`[honcho] Body: ${JSON.stringify(anyError.body)}`);
      }
    } finally {
      if (run.runId) state.turnProvenance?.delete(provenanceKey(run));
      if (isSubagentSession(run)) clearInitialSubagentSpawn(run);
    }
  });
}
