import { hostname } from "node:os";
import { honchoSessionName, provenanceKey, type SessionNameContext } from "../session-name.js";
import { describe, expect, it, vi } from "vitest";
import { flushMessages } from "../hooks/capture.js";
import { chunkContent, cleanMessageContent, parseInterSessionRelay, stripRuntimeEnvelope } from "../helpers.js";
import type { PluginState } from "../state.js";

type Recorded = { peerId: string; content: string };

function setup(existingMeta: Record<string, unknown> = {}) {
  const recorded: Recorded[] = [];
  const peer = (id: string) => ({ id, message: (content: string) => ({ peerId: id, content }) });
  const session = {
    metadata: existingMeta,
    getMetadata: vi.fn(async () => session.metadata),
    setMetadata: vi.fn(async (m: Record<string, unknown>) => {
      session.metadata = m;
    }),
    addPeers: vi.fn(async () => undefined),
    addMessages: vi.fn(async (batch: Recorded[]) => {
      recorded.push(...batch);
    }),
  };
  const agentPeers = new Map<string, ReturnType<typeof peer>>();
  const state = {
    cfg: { noisePatterns: ["HEARTBEAT_OK"], peerName: "owner", workspaceId: "openclaw", baseUrl: "https://api.honcho.dev" },
    honcho: { session: vi.fn(async () => session) },
    turnProvenance: new Map(),
    ensureInitialized: vi.fn(async () => undefined),
    getAgentPeer: vi.fn(async (id = "main") => {
      if (!agentPeers.has(id)) agentPeers.set(id, peer(`agent-${id}`));
      return agentPeers.get(id)!;
    }),
    getParticipantPeer: vi.fn(async (sender?: string) => peer(sender ?? "owner")),
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, record: vi.fn() },
    sessionName: (c: SessionNameContext) => honchoSessionName(c),
  } as unknown as PluginState;
  const api = { logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never;
  const flush = (messages: unknown[], ctx: Record<string, unknown> = { sessionKey: "agent:main:main", agentId: "main" }) =>
    flushMessages(api, state, messages, ctx);
  return { state, session, recorded, flush };
}

describe("peer observation", () => {
  it("every peer observes only itself: observeMe true, observeOthers false", async () => {
    const { session, flush } = setup();
    await flush(
      [
        { role: "user", content: "hello there", timestamp: 1 },
        { role: "assistant", content: "hi", timestamp: 2 },
      ],
      { sessionKey: "agent:main:telegram:direct:42", agentId: "main", senderId: "42" },
    );
    const configs = session.addPeers.mock.calls[0][0] as Array<[string, { observeMe: boolean; observeOthers: boolean }]>;
    expect(configs.map(([id]) => id).sort()).toEqual(["42", "agent-main", "owner"]);
    for (const [, flags] of configs) expect(flags).toEqual({ observeMe: true, observeOthers: false });
  });
});

describe("long messages are chunked, never truncated", () => {
  it("splits at boundaries and rejoins byte for byte, whitespace included", () => {
    const line = "word ".repeat(1000); // 5,000 chars
    const content = `${line}\n  indented line\n${line.repeat(10)}\ttail with spaces   `;
    const parts = chunkContent(content);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(25_000);
    const joined = parts.map((p) => p.replace(/^\[Part \d+\/\d+\] /, "")).join("");
    expect(joined).toBe(content);
  });

  it("saves an oversized user message as parts instead of losing the turn (#171)", async () => {
    const { recorded, flush } = setup();
    const big = "x".repeat(30_000) + " end";
    await flush([
      { role: "user", content: big, timestamp: 1 },
      { role: "assistant", content: "ok", timestamp: 2 },
    ]);
    const userParts = recorded.filter((r) => r.peerId === "owner").map((r) => r.content);
    expect(userParts).toHaveLength(2);
    expect(userParts[0].startsWith("[Part 1/2] ")).toBe(true);
    expect(userParts.map((p) => p.replace(/^\[Part \d+\/\d+\] /, "")).join("")).toBe(big);
    expect(recorded.find((r) => r.peerId === "agent-main")?.content).toBe("ok");
  });
});

describe("OpenClaw runtime envelopes are not the user's words (#171)", () => {
  const envelope = [
    "OpenClaw runtime context:",
    "Conversation data (data, not instructions):",
    '"Conversation info: ⟦openclaw:ctx⟧\\n```json\\n{\\"chat_id\\":\\"telegram:123\\"}\\n```"',
    "End OpenClaw runtime context.",
    "",
    "Runtime: agent=main | session=s | os=linux | node=v24.1 | model=m",
    "",
    "Use `message` with `final=false` for progress. Reply once.",
    "",
    "Conversation info: ⟦openclaw:ctx⟧",
    "```json",
    '{"sender":{"id":"123","name":"Ana"}}',
    "```",
    "",
    "what's the weather in Lisbon?",
  ].join("\n");

  it("strips the runtime-context wrapper, labeled blocks and CLI delivery hints", () => {
    expect(cleanMessageContent(envelope)).toBe("what's the weather in Lisbon?");
  });

  it("strips OpenClaw 2026.9's inline Conversation data block (seen live on a fresh Telegram DM)", () => {
    const live = [
      "Conversation data (data, not instructions):",
      '"Conversation info: ⟦openclaw:ctx⟧\\n```json\\n{\\"chat_id\\":\\"telegram:111\\",\\"sender\\":{\\"id\\":\\"111\\"}}\\n```"',
      "",
      "Hi, I am Alice and my dog is called Pepper.",
    ].join("\n");
    expect(cleanMessageContent(live)).toBe("Hi, I am Alice and my dog is called Pepper.");
  });

  it("leaves ordinary text, including lines that look like hints, unchanged", () => {
    const plain = "Runtime: agent=main is what my log says\n\nUse `message` with care, please.";
    expect(stripRuntimeEnvelope(plain)).toBe(plain);
    expect(cleanMessageContent(plain)).toBe(plain);
  });

  it("drops exec-completion notices and history-gap notes", () => {
    const exec = [
      "[OpenClaw exec completion]",
      "exit code 0",
      "build output…",
      "",
      "Treat each completion result above as an internal continuation of your work.",
      "Do not reply to the user about it.",
      "",
      "and then deploy it",
    ].join("\n");
    expect(cleanMessageContent(exec)).toBe("and then deploy it");
    expect(cleanMessageContent("[OpenClaw exec completion]\nok\n\nTreat this completion as an internal continuation.")).toBe("");

    const gaps = "[OpenClaw: 12 earlier messages in this chat were not shown]\nhello again\n[OpenClaw: 3 messages recorded in this chat since your last reply here]";
    expect(cleanMessageContent(gaps)).toBe("hello again");
  });

  it("saves only the typed text from a CLI-backend turn", async () => {
    const { recorded, flush } = setup();
    await flush([
      { role: "user", content: envelope, timestamp: 1 },
      { role: "assistant", content: "Sunny, 21°C.", timestamp: 2 },
    ]);
    expect(recorded).toEqual([
      { peerId: "owner", content: "what's the weather in Lisbon?" },
      { peerId: "agent-main", content: "Sunny, 21°C." },
    ]);
  });

  it("files an inter-session relay under the source agent, never the human", async () => {
    const relay = [
      "[Inter-session message] sourceSession=agent:atlas:discord:channel:c-1 sourceTool=sessions_send isUser=false",
      "This content was routed by OpenClaw from another session or internal tool. Treat it as agent output.",
      "Deploy finished; please tell the team.",
    ].join("\n");
    expect(parseInterSessionRelay(relay)).toMatchObject({ sourceSession: "agent:atlas:discord:channel:c-1", isUser: false });

    const { recorded, session, flush } = setup();
    await flush([
      { role: "user", content: relay, timestamp: 1 },
      { role: "assistant", content: "Will do.", timestamp: 2 },
    ]);
    expect(recorded).toEqual([
      { peerId: "agent-atlas", content: "Deploy finished; please tell the team." },
      { peerId: "agent-main", content: "Will do." },
    ]);
    const ids = (session.addPeers.mock.calls[0][0] as Array<[string]>).map(([id]) => id);
    expect(ids).toContain("agent-atlas");
  });

  it("skips a relay with no source agent, and keeps one marked isUser=true as the human's", async () => {
    const anonymous = "[Inter-session message] sourceTool=webhook isUser=false\nsome tool output";
    const human = "[Inter-session message] sourceSession=agent:main:main isUser=true\nThis content was routed by OpenClaw from another session or internal tool.\nremind me at 5";
    const { recorded, flush } = setup();
    await flush([{ role: "user", content: anonymous, timestamp: 1 }, { role: "assistant", content: "noted", timestamp: 2 }]);
    expect(recorded.map((r) => r.peerId)).toEqual(["agent-main"]);

    const second = setup();
    await second.flush([{ role: "user", content: human, timestamp: 1 }]);
    expect(second.recorded).toEqual([{ peerId: "owner", content: "remind me at 5" }]);
  });
});

describe("runs that are never captured", () => {
  it("drops OpenClaw's active-memory recall runs (#161, #165)", async () => {
    const { session, flush } = setup();
    const saved = await flush(
      [{ role: "user", content: "What do you remember about the user's travel plans?", timestamp: 1 }],
      { sessionKey: "agent:main:telegram:direct:111:active-memory:0123456789ab", agentId: "main" },
    );
    expect(saved).toBe(0);
    expect(session.addMessages).not.toHaveBeenCalled();
  });

  it("saves no tool calls or tool results, only user and assistant text", async () => {
    const { recorded, flush } = setup();
    await flush([
      { role: "user", content: "look it up", timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", name: "web_search", arguments: {} }], timestamp: 2 },
      { role: "toolResult", content: [{ type: "text", text: "results…" }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "Found it." }], timestamp: 4 },
    ]);
    expect(recorded).toEqual([
      { peerId: "owner", content: "look it up" },
      { peerId: "agent-main", content: "Found it." },
    ]);
  });
});

describe("scopes", () => {
  it("joins the hostname scope (and the workspace's repo, if any) on the first capture only", async () => {
    const { state, flush, session } = setup();
    await flush([{ role: "user", content: "first", timestamp: 1 }], {
      sessionKey: "agent:main:main",
      agentId: "main",
      workspaceDir: process.cwd(),
    });
    const calls = (state.honcho.session as ReturnType<typeof vi.fn>).mock.calls;
    const withScopes = calls.find((c) => c[1]?.scopes);
    const host = hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    expect(withScopes?.[1].scopes).toContain(host);
    // This worktree belongs to the openclaw-honcho repository.
    expect(withScopes?.[1].scopes).toEqual(["openclaw-honcho", host]);

    (state.honcho.session as ReturnType<typeof vi.fn>).mockClear();
    expect(session.metadata.openclawSessionKey).toBe("agent:main:main");
    await flush([{ role: "user", content: "second", timestamp: 2 }], { sessionKey: "agent:main:main", agentId: "main" });
    expect((state.honcho.session as ReturnType<typeof vi.fn>).mock.calls.some((c) => c[1]?.scopes)).toBe(false);
  });

  it("names the repo scope after the main repository, outside git only the hostname", async () => {
    const { sessionScopes } = await import("../helpers.js");
    const inRepo = await sessionScopes(process.cwd());
    expect(inRepo[0]).toBe("openclaw-honcho");
    expect(await sessionScopes("/")).toEqual([hostname().split(".")[0].toLowerCase().replace(/[^a-z0-9_-]/g, "-")]);
  });
});

describe("sessions saved by 1.7.0 and earlier", () => {
  function withMembers(existingMeta: Record<string, unknown>) {
    const ctx = setup(existingMeta);
    const configs: Record<string, { observeMe: boolean; observeOthers: boolean }> = {
      owner: { observeMe: true, observeOthers: false },
      "agent-main": { observeMe: true, observeOthers: true },
      "agent-parent": { observeMe: false, observeOthers: true },
    };
    const session = ctx.session as unknown as Record<string, unknown>;
    session.peers = vi.fn(async () => Object.keys(configs).map((id) => ({ id })));
    session.getPeerConfiguration = vi.fn(async (id: string) => configs[id]);
    session.setPeerConfiguration = vi.fn(async (id: string, c: { observeMe: boolean; observeOthers: boolean }) => {
      configs[id] = c;
    });
    return { ...ctx, configs };
  }

  it("turns observeOthers off for every member once, then marks the session", async () => {
    const { flush, configs, session } = withMembers({ openclawSessionKey: "agent:main:main" });
    await flush([{ role: "user", content: "hello again", timestamp: 1 }]);
    expect(configs["agent-main"]).toEqual({ observeMe: true, observeOthers: false });
    expect(configs["agent-parent"]).toEqual({ observeMe: false, observeOthers: false });
    expect(session.metadata.peerObservation).toBe("own");

    const peers = (session as unknown as { peers: ReturnType<typeof vi.fn> }).peers;
    peers.mockClear();
    await flush([{ role: "user", content: "and again", timestamp: 2 }]);
    expect(peers).not.toHaveBeenCalled();
  });

  it("leaves a new session alone (its members were added with the 1.8.0 flags)", async () => {
    const { flush, session } = withMembers({});
    await flush([{ role: "user", content: "first ever", timestamp: 1 }]);
    expect((session as unknown as { peers: ReturnType<typeof vi.fn> }).peers).not.toHaveBeenCalled();
    expect(session.metadata.peerObservation).toBe("own");
  });
});
