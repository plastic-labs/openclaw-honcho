import { Type } from "@sinclair/typebox";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { PluginState } from "../state.js";
import { toolSessionContext } from "../session-name.js";

export function registerAskTool(api: OpenClawPluginApi, state: PluginState): void {
  api.registerTool(
    (toolCtx) => ({
      name: "honcho_ask",
      label: "Ask Honcho",
      description:
        "Ask Honcho a question about the user and get a direct answer. Use 'quick' depth for simple factual lookups, 'thorough' for questions requiring synthesis across multiple interactions.",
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
        },
        { additionalProperties: false }
      ),
      async execute(_toolCallId, params) {
        const { query, depth = "quick" } = params as {
          query: string;
          depth?: "quick" | "thorough";
        };

        await state.ensureInitialized();
        const sessionKey = state.sessionName(toolSessionContext(toolCtx));
        const participantPeer = await state.resolveToolParticipantPeer(toolCtx, sessionKey);

        const reasoningLevel = depth === "thorough" ? "high" : "low";
        // The participant's own view of themselves, not the agent's view of them.
        const answer = await participantPeer.chat(query, { reasoningLevel });

        return {
          content: [{ type: "text", text: answer! }],
          details: { query, depth, answer },
        };
      },
    }),
    { name: "honcho_ask" }
  );
}
