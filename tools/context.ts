import { Type } from "@sinclair/typebox";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { PluginState } from "../state.js";
import { buildSessionKey } from "../helpers.js";

export function registerContextTool(api: OpenClawPluginApi, rootState: PluginState): void {
  api.registerTool(
    (toolCtx) => ({
      name: "honcho_context",
      label: "Get User Context",
      description:
        "Retrieve this agent’s observed knowledge about the user. Use 'card' for a quick key-facts list, 'full' for the complete representation.",
      parameters: Type.Object(
        {
          detail: Type.Optional(
            Type.Unsafe<"card" | "full">({
              type: "string",
              enum: ["card", "full"],
              description: "Detail level: 'card' for key facts (default, fast), 'full' for broad representation.",
            })
          ),
        },
        { additionalProperties: false }
      ),
      async execute(_toolCallId, params) {
        const state = rootState.getAgentContext(toolCtx.agentId, toolCtx.sessionKey);
        const { detail = "card" } = params as { detail?: "card" | "full" };

        await state.ensureInitialized();
        const participantPeer = await state.resolveToolParticipantPeer(
          toolCtx,
          buildSessionKey({ sessionKey: toolCtx.sessionKey, agentId: toolCtx.agentId }),
        );

        const observerScoped = state.cfg.toolScope !== "workspace";
        const reader = observerScoped ? await state.getAgentPeer(toolCtx.agentId) : participantPeer;

        if (detail === "card") {
          const card = await reader.card(observerScoped ? participantPeer : undefined).catch((err) => {
            // Only treat NotFoundError as empty; re-throw others or log
            if (err?.name === "NotFoundError") return null;
            // Optionally log unexpected errors for debugging
            console.warn("honcho_context card() error:", err);
            return null;
          });

          if (!card?.length) {
            return {
              content: [
                {
                  type: "text",
                  text: "No profile facts available yet. The user's profile builds over time through conversations.",
                },
              ],
              details: { detail, factCount: 0, facts: [] },
            };
          }

          return {
            content: [
              {
                type: "text",
                text: `## User Profile\n\n${card.map((f) => `• ${f}`).join("\n")}`,
              },
            ],
            details: { detail, factCount: card.length, facts: card },
          };
        }

        // detail === "full"
        const representation = await reader.representation({
          ...(observerScoped ? { target: participantPeer } : {}),
          includeMostFrequent: true,
        });

        if (!representation) {
          return {
            content: [
              {
                type: "text",
                text: "No context available yet. Context builds over time through conversations.",
              },
            ],
            details: { detail, representationLength: 0, representation: "" },
          };
        }

        return {
          content: [{ type: "text", text: `## User Context\n\n${representation}` }],
          details: { detail, representationLength: representation.length, representation },
        };
      },
    }),
    { name: "honcho_context" }
  );
}
