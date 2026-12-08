// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { PluginState } from "../state.js";

/**
 * Compaction keeps the Honcho session. When OpenClaw rotates the physical
 * sessionId during compaction, the new id is recorded as an alias of the
 * conversation's first one, so capture keeps writing to the same Honcho
 * session. /new and /reset move it to a new Honcho session on purpose: some
 * OpenClaw releases mint a new sessionId for them, others reset in place, so
 * the reset is counted (`before_reset`) and names the next generation.
 */
export function registerSessionHooks(api: OpenClawPluginApi, state: PluginState): void {
  api.on("after_compaction", (event: { previousSessionId?: string }, ctx: { sessionId?: string }) => {
    state.sessionAliases.record(event?.previousSessionId, ctx?.sessionId);
  });
  api.on("session_end", (event: { sessionId?: string; nextSessionId?: string; reason?: string }) => {
    if (event?.reason === "compaction") state.sessionAliases.record(event.sessionId, event.nextSessionId);
  });
  // /new and /reset. OpenClaw 2026.9.x resets in place and keeps the sessionId,
  // so the reset itself is what moves the conversation to a new Honcho session.
  api.on("before_reset", (_event: { reason?: string }, ctx: { sessionId?: string }) => {
    state.sessionAliases.recordReset(ctx?.sessionId);
  });
}
