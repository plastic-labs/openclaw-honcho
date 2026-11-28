import type { PluginState } from "../state.js";

/** Files belong to an explicit agent, including files attributed to its owner. */
export async function resolveUploadTarget(state: PluginState, agentId: string, peer: "owner" | "agent") {
  const context = state.getAgentContext(agentId);
  await context.ensureInitialized();
  const targetPeer = peer === "owner"
    ? await context.getParticipantPeer()
    : await context.getAgentPeer(agentId);
  const session = await context.honcho.session("migration-setup");
  await session.addPeers([targetPeer, { observeMe: true, observeOthers: peer === "agent" }]);
  return { context, targetPeer, session };
}
