import type { TurnProvenance } from "./state.js";
import { provenanceKey } from "./session-name.js";
import { initialSubagentSpawn } from "./hooks/subagent.js";

export function readTurnProvenance(value: unknown): TurnProvenance | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, sourceSessionKey } = value as Record<string, unknown>;
  if (kind !== "external_user" && kind !== "inter_session" && kind !== "internal_system") return;
  return { kind, ...(typeof sourceSessionKey === "string" ? { sourceSessionKey } : {}) };
}

type RunContext = { sessionKey?: string; sessionId?: string; runId?: string; inputProvenance?: unknown };

export function resolveTurnProvenance(
  ctx: RunContext,
  message: unknown,
  cache?: ReadonlyMap<string, TurnProvenance>,
): TurnProvenance | undefined {
  const onMessage = readTurnProvenance((message as { provenance?: unknown } | null)?.provenance);
  const onContext = readTurnProvenance(ctx.inputProvenance);
  // Either current source can veto a human classification. Never use prompt
  // provenance for another run, or let it override a current source.
  return [onMessage, onContext].find((p) => p?.kind === "internal_system")
    ?? [onMessage, onContext].find((p) => p?.kind === "inter_session")
    ?? onMessage ?? onContext
    ?? (ctx.runId ? readTurnProvenance(cache?.get(provenanceKey(ctx))) : undefined);
}

export function isExternalSubagentTurn(ctx: RunContext, provenance?: TurnProvenance): boolean {
  return provenance?.kind === "external_user" && !initialSubagentSpawn(ctx);
}
