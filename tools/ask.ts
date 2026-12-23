import { Type } from "@sinclair/typebox";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { scopeName } from "../helpers.js";
import type { PluginState } from "../state.js";
import { toolSessionContext } from "../session-name.js";

/** What the model hears when the key's level refuses a scoped question. */
export const KEY_LEVEL_NOTICE =
  "`scope` needs a workspace-level Honcho key, and this one is limited to a peer or session. Ask again without `scope` to search the user's whole memory.";

/**
 * Honcho refused a scoped question because of the key's level ("`scope` requires a
 * workspace- or admin-level key", "JWT not permissioned for this resource"), not
 * because the credential is bad.
 */
export function isKeyLevelDenied(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  const message = error instanceof Error ? error.message : "";
  return (status === 401 || status === 403) && /workspace- or admin-level|not permissioned/i.test(message);
}

/** One scope name or several, cleaned the way sessions join them; undefined when none remain. */
export function parseScope(value: unknown): string | string[] | undefined {
  const names = (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => scopeName(v.trim()))
    .filter((v) => /[a-z0-9]/.test(v));
  const unique = [...new Set(names)];
  if (unique.length === 0) return undefined;
  return unique.length === 1 ? unique[0] : unique;
}

export function registerAskTool(api: OpenClawPluginApi, state: PluginState): void {
  api.registerTool(
    (toolCtx) => ({
      name: "honcho_ask",
      label: "Ask Honcho",
      description:
        "Ask Honcho a question about the user and get a direct answer, from everything Honcho knows about them. Use 'quick' depth for simple factual lookups, 'thorough' for questions requiring synthesis across multiple interactions. Pass `scope` to answer only from the sessions in one or more scopes (each conversation is in a scope for its repository, when it has one, and one for this machine's hostname).",
      parameters: Type.Object(
        {
          query: Type.String({
            description: "Question about the user (e.g., 'What's their name?', 'Describe their communication style')",
          }),
          depth: Type.Optional(
            Type.Unsafe<"quick" | "thorough">({
              type: "string",
              enum: ["quick", "thorough"],
              description: "Reasoning depth: 'quick' for simple facts (default), 'thorough' for synthesis and analysis.",
            })
          ),
          scope: Type.Optional(
            Type.Union([Type.String(), Type.Array(Type.String())], {
              description: "Scope name, or several, to limit the answer to (e.g. a repository or machine name). Needs a workspace-level key.",
            })
          ),
        },
        { additionalProperties: false }
      ),
      async execute(_toolCallId, params) {
        const { query, depth = "quick" } = params as {
          query: string;
          depth?: "quick" | "thorough";
          scope?: string | string[];
        };
        const scope = parseScope((params as { scope?: unknown }).scope);

        const memory = state.forAgent(toolCtx);
        await memory.ensureInitialized();
        const sessionKey = memory.sessionName(toolSessionContext(toolCtx));
        const participantPeer = await memory.resolveToolParticipantPeer(toolCtx, sessionKey);

        const reasoningLevel = depth === "thorough" ? "high" : "low";
        // The participant's own view of themselves, not the agent's view of them.
        let answer: string | null;
        try {
          answer = await participantPeer.chat(query, { ...(scope ? { scope } : {}), reasoningLevel });
        } catch (error) {
          // A scoped question this key can't ask is the model's to rephrase, not a broken sign-in.
          if (scope && isKeyLevelDenied(error)) {
            return {
              content: [{ type: "text", text: KEY_LEVEL_NOTICE }],
              details: { query, depth, scope, answer: null, keyLevelDenied: true },
            };
          }
          throw error;
        }

        return {
          content: [{ type: "text", text: answer! }],
          details: { query, depth, ...(scope ? { scope } : {}), answer },
        };
      },
    }),
    { name: "honcho_ask" }
  );
}
