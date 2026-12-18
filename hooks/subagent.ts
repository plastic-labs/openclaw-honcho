// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
// @ts-ignore - resolved by openclaw runtime
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import { normalizeSessionKey } from "../helpers.js";

const MAX_PENDING_SPAWNS = 1000;

/** Initial spawn only. A later turn in a bound thread must not inherit its parent. */
export const subagentParentMap = new Map<string, { runId: string; parentAgentId?: string }>();

export function initialSubagentSpawn(ctx: { sessionKey?: string; runId?: string }) {
  const spawn = subagentParentMap.get(normalizeSessionKey(ctx.sessionKey).toLowerCase());
  return spawn && spawn.runId === ctx.runId ? spawn : undefined;
}

export function clearInitialSubagentSpawn(ctx: { sessionKey?: string; runId?: string }): void {
  if (initialSubagentSpawn(ctx)) subagentParentMap.delete(normalizeSessionKey(ctx.sessionKey).toLowerCase());
}

export function registerSubagentHooks(api: OpenClawPluginApi): void {
  api.on("subagent_spawned", (event, ctx) => {
    const childSessionKey = event.childSessionKey ?? ctx.childSessionKey;
    const runId = event.runId ?? ctx.runId;
    if (!childSessionKey || !runId) return;
    const parentAgentId = parseAgentSessionKey(ctx.requesterSessionKey)?.agentId.toLowerCase();
    const key = normalizeSessionKey(childSessionKey).toLowerCase();
    subagentParentMap.delete(key);
    subagentParentMap.set(key, { runId, parentAgentId });
    if (subagentParentMap.size > MAX_PENDING_SPAWNS) {
      subagentParentMap.delete(subagentParentMap.keys().next().value);
    }
  });
}
