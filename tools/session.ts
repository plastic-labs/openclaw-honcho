import { Type } from "@sinclair/typebox";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { PluginState } from "../state.js";
import { cleanMessageContent, isSubagentSession } from "../helpers.js";
import { isExternalSubagentTurn, resolveTurnProvenance } from "../provenance.js";
import { subagentSessionName, toolSessionContext } from "../session-name.js";

export function registerSessionTool(api: OpenClawPluginApi, state: PluginState): void {
  api.registerTool(
    (toolCtx) => ({
      name: "honcho_session",
      label: "Get Session History",
      description:
        "Retrieve conversation history and summary from the current session. Supports semantic search within the session. Does not access cross-session memory.",
      parameters: Type.Object(
        {
          includeMessages: Type.Optional(
            Type.Boolean({
              description: "Include recent message history (default: true)",
            })
          ),
          includeSummary: Type.Optional(
            Type.Boolean({
              description: "Include summary of earlier conversation (default: true)",
            })
          ),
          searchQuery: Type.Optional(
            Type.String({
              description: "Semantic search query to find specific topics in the conversation",
            })
          ),
          messageLimit: Type.Optional(
            Type.Number({
              description: "Approximate token budget for messages (default: 4000)",
              minimum: 100,
              maximum: 32000,
            })
          ),
        },
        { additionalProperties: false }
      ),
      async execute(_toolCallId, params) {
        const {
          includeMessages = true,
          includeSummary = true,
          searchQuery,
          messageLimit = 4000,
        } = params as {
          includeMessages?: boolean;
          includeSummary?: boolean;
          searchQuery?: string;
          messageLimit?: number;
        };

        await state.ensureInitialized();
        const run = toolCtx as typeof toolCtx & { runId?: string; inputProvenance?: unknown };
        const machine = isSubagentSession(run) && !isExternalSubagentTurn(run, resolveTurnProvenance(run, undefined, state.turnProvenance));
        const naming = toolSessionContext(toolCtx);
        const sessionKey = machine
          ? subagentSessionName(naming, state.sessionAliases.baseOf)
          : state.sessionName(naming);
        const participantPeer = machine ? undefined : await state.resolveToolParticipantPeer(toolCtx, sessionKey);

        try {
          const session = await state.honcho.session(sessionKey);

          const context = await session.context({
            summary: includeSummary,
            tokens: messageLimit,
            // The participant's own view; the agent no longer models anyone.
            peerTarget: participantPeer,
            representationOptions: !machine && searchQuery ? { searchQuery } : undefined,
            // Nonmachine representations must remain current-session-only.
            limitToSession: !machine,
          });
          // Machine tasks are searchable messages, not derived peer observations.
          const matched = machine && searchQuery && includeMessages ? await session.search(searchQuery) : context.messages;
          const peerCard = machine ? [] : context.peerCard ?? [];
          const representation = machine ? null : context.peerRepresentation ?? null;
          const sections: string[] = [];

          if (context.summary?.content) {
            sections.push(
              `## Earlier Conversation Summary\n\n${context.summary.content}`
            );
          }

          if (peerCard.length) {
            sections.push(
              `## User Profile\n\n${peerCard.map((f) => `• ${f}`).join("\n")}`
            );
          }

          if (representation) {
            sections.push(
              `## User Context\n\n${representation}`
            );
          }

          const messages = includeMessages
            ? matched.map((msg) => ({
                speaker: !machine && state.isParticipantPeerId(msg.peerId) ? "User" : "OpenClaw",
                createdAt: msg.createdAt ?? null,
                content: cleanMessageContent(msg.content as string),
              }))
            : [];

          if (messages.length > 0) {
            const messageLines = messages.map((msg) => {
              const timestamp = msg.createdAt
                ? new Date(msg.createdAt).toLocaleString()
                : "";
              return `**${msg.speaker}**${timestamp ? ` (${timestamp})` : ""}:\n${msg.content}`;
            });
            sections.push(
              `## Recent Messages (${messages.length})\n\n${messageLines.join("\n\n---\n\n")}`
            );
          }

          if (sections.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: "No conversation history available for this session yet.",
                },
              ],
              details: {
                messageCount: 0,
                hasSummary: false,
                sessionKey,
                summary: null,
                peerCard: [],
                representation: null,
                messages: [],
              },
            };
          }

          const searchNote = searchQuery
            ? `\n\n*Results filtered by search: "${searchQuery}"*`
            : "";

          return {
            content: [
              {
                type: "text",
                text: sections.join("\n\n---\n\n") + searchNote,
              },
            ],
            details: {
              messageCount: matched.length,
              hasSummary: !!context.summary?.content,
              sessionKey,
              summary: context.summary?.content ?? null,
              peerCard,
              representation,
              messages,
            },
          };
        } catch (error) {
          const isNotFound =
            error instanceof Error &&
            (error.name === "NotFoundError" ||
              error.message.toLowerCase().includes("not found"));

          if (isNotFound) {
            return {
              content: [
                {
                  type: "text",
                  text: "No conversation history found. This appears to be a new session.",
                },
              ],
              details: {
                messageCount: 0,
                hasSummary: false,
                sessionKey,
                summary: null,
                peerCard: [],
                representation: null,
                messages: [],
              },
            };
          }

          throw error;
        }
      },
    }),
    { name: "honcho_session" }
  );
}
