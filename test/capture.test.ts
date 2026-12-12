import { describe, expect, it, vi } from "vitest";
import { honchoSessionName, provenanceKey, type SessionNameContext } from "../session-name.js";
import { flushMessages } from "../hooks/capture.js";
import type { PluginState } from "../state.js";

const SENTINEL = "Conversation info (untrusted metadata):";

function metadataBlock(payload: Record<string, unknown>): string {
  return [SENTINEL, "```json", JSON.stringify(payload, null, 2), "```"].join("\n");
}

type CapturedMeta = Record<string, unknown>;

type SessionStub = {
  metadata: CapturedMeta;
  setMetadata: ReturnType<typeof vi.fn>;
  getMetadata: ReturnType<typeof vi.fn>;
  addPeers: ReturnType<typeof vi.fn>;
  addMessages: ReturnType<typeof vi.fn>;
};

function createMockState(): { state: PluginState; session: SessionStub } {
  const session: SessionStub = {
    metadata: {},
    getMetadata: vi.fn(async () => session.metadata),
    setMetadata: vi.fn(async (next: CapturedMeta) => {
      session.metadata = next;
    }),
    addPeers: vi.fn(async () => undefined),
    addMessages: vi.fn(async () => undefined),
  };

  const agentPeer = { id: "agent-main", message: vi.fn((text: string) => ({ text })) };
  const ownerPeer = { id: "owner", message: vi.fn((text: string) => ({ text })) };

  const state = {
    cfg: {
      noisePatterns: [],
      captureUnattributedMessages: true,
      peerName: "owner", ownerObserveOthers: false,
      crossSessionSearch: true,
      workspaceId: "openclaw",
      baseUrl: "https://api.honcho.dev",
    },
    honcho: {
      // Mirrors real Honcho SDK: passing `metadata` on session() REPLACES the
      // persisted metadata. Tests that don't want this clobber must call
      // session() without a metadata argument.
      session: vi.fn(async (_key: string, opts?: { metadata?: CapturedMeta }) => {
        if (opts?.metadata) session.metadata = { ...opts.metadata };
        return session;
      }),
    },
    ensureInitialized: vi.fn(async () => undefined),
    getAgentPeer: vi.fn(async () => agentPeer),
    getParticipantPeer: vi.fn(async () => ownerPeer),
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, record: vi.fn() },
    sessionName: (c: SessionNameContext) => honchoSessionName(c),
  } as unknown as PluginState;

  return { state, session };
}

function loggerStub() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

describe("flushMessages metadata", () => {
  it("writes openclawSessionKey, sessionClass, messageProvider, and lastSessionId", async () => {
    const { state, session } = createMockState();
    const api = { logger: loggerStub() } as never;

    const saved = await flushMessages(
      api,
      state,
      [
        { role: "user", content: "hello", timestamp: 1 },
        { role: "assistant", content: "hi there", timestamp: 2 },
      ],
      {
        sessionKey: "agent:main:discord:dm:user-1",
        agentId: "main",
        sessionId: "uuid-current",
        messageProvider: "discord",
      },
    );

    expect(saved).toBe(2);
    expect(session.setMetadata).toHaveBeenCalled();
    const meta = session.metadata;
    expect(meta.openclawSessionKey).toBe("agent:main:discord:dm:user-1");
    expect(meta.sessionClass).toBe("chat");
    expect(meta.messageProvider).toBe("discord");
    expect(meta.lastSessionId).toBe("uuid-current");
    expect(meta.agentId).toBe("main");
  });

  it("records participantSenderId from the latest user message in the batch", async () => {
    const { state, session } = createMockState();
    const api = { logger: loggerStub() } as never;

    await flushMessages(
      api,
      state,
      [
        {
          role: "user",
          content: `${metadataBlock({ sender_id: "U-alice" })}\n\nhi`,
          timestamp: 1,
        },
        {
          role: "user",
          content: `${metadataBlock({ sender_id: "U-bob" })}\n\nhello`,
          timestamp: 2,
        },
        { role: "assistant", content: "reply", timestamp: 3 },
      ],
      {
        sessionKey: "agent:main:discord:group:c-1",
        agentId: "main",
      },
    );

    expect(session.metadata.participantSenderId).toBe("U-bob");
  });

  it("skips subagent turns without touching Honcho", async () => {
    const { state } = createMockState();
    const api = { logger: loggerStub() } as never;

    const saved = await flushMessages(
      api,
      state,
      [
        { role: "user", content: "Summarize the sample notes for the parent agent.", timestamp: 1 },
        { role: "assistant", content: "Here is the summary.", timestamp: 2 },
      ],
      { sessionKey: "agent:main:subagent:research-1", agentId: "main" },
    );

    expect(saved).toBe(0);
    expect(state.ensureInitialized).not.toHaveBeenCalled();
    expect(state.getAgentPeer).not.toHaveBeenCalled();
    expect(state.getParticipantPeer).not.toHaveBeenCalled();
    expect(state.honcho.session).not.toHaveBeenCalled();
  });

  it("omits messageProvider and lastSessionId when not provided", async () => {
    const { state, session } = createMockState();
    const api = { logger: loggerStub() } as never;

    await flushMessages(
      api,
      state,
      [{ role: "user", content: "hello", timestamp: 1 }],
      { sessionKey: "agent:main:discord:dm:user-1", agentId: "main" },
    );

    expect(session.metadata).not.toHaveProperty("messageProvider");
    expect(session.metadata).not.toHaveProperty("lastSessionId");
  });
});

describe("flushMessages batching", () => {
  it("chunks a long turn into requests of at most 100 messages", async () => {
    const { state, session } = createMockState();
    const api = { logger: loggerStub() } as never;

    // One turn: the user prompt plus 115 assistant messages exceeds Honcho's
    // 100-per-request limit (HTTP 422).
    const messages = [
      { role: "user", content: "go", timestamp: 1 },
      ...Array.from({ length: 115 }, (_, i) => ({
        role: "assistant",
        content: `step ${i}`,
        timestamp: i + 2,
      })),
    ];

    const saved = await flushMessages(api, state, messages, {
      sessionKey: "agent:main:discord:dm:user-1",
      agentId: "main",
    });

    expect(saved).toBe(116);
    expect(session.addMessages).toHaveBeenCalledTimes(2);
    expect(session.addMessages.mock.calls[0][0]).toHaveLength(100);
    expect(session.addMessages.mock.calls[1][0]).toHaveLength(16);
    expect(session.setMetadata).toHaveBeenCalledTimes(1);
  });

  it("saves only the current turn from a full transcript", async () => {
    const { state, session } = createMockState();
    const api = { logger: loggerStub() } as never;

    await flushMessages(
      api,
      state,
      [
        { role: "user", content: "earlier turn", timestamp: 1 },
        { role: "assistant", content: "earlier reply", timestamp: 2 },
        { role: "user", content: "this turn", timestamp: 3 },
        { role: "assistant", content: "this reply", timestamp: 4 },
      ],
      { sessionKey: "agent:main:discord:dm:user-1", agentId: "main" },
    );

    expect(session.addMessages).toHaveBeenCalledTimes(1);
    expect(session.addMessages.mock.calls[0][0].map((m: { text: string }) => m.text)).toEqual([
      "this turn",
      "this reply",
    ]);
  });
});

/* ── Paths e2e can't cheaply reach: relays, and sessions saved by 1.x ───── */

type Recorded = { peerId: string; content: string };

/** Capture over a recording session whose agent peers are minted per agent id. */
function recordingState(existingMeta: Record<string, unknown> = {}) {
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
  const state = {
    cfg: { noisePatterns: [], peerName: "owner", workspaceId: "openclaw", baseUrl: "https://api.honcho.dev" },
    honcho: { session: vi.fn(async () => session) },
    turnProvenance: new Map(),
    ensureInitialized: vi.fn(async () => undefined),
    getAgentPeer: vi.fn(async (id = "main") => peer(`agent-${id}`)),
    getParticipantPeer: vi.fn(async (sender?: string) => peer(sender ?? "owner")),
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, record: vi.fn() },
    sessionName: (c: SessionNameContext) => honchoSessionName(c),
  } as unknown as PluginState;
  const flush = (messages: unknown[]) =>
    flushMessages({ logger: loggerStub() } as never, state, messages, { sessionKey: "agent:main:main", agentId: "main" });
  return { session, recorded, flush };
}

describe("inter-session relays (#171)", () => {
  it("files a relay under the source agent, never the human", async () => {
    const relay = [
      "[Inter-session message] sourceSession=agent:atlas:discord:channel:c-1 sourceTool=sessions_send isUser=false",
      "This content was routed by OpenClaw from another session or internal tool. Treat it as agent output.",
      "Deploy finished; please tell the team.",
    ].join("\n");
    const { recorded, session, flush } = recordingState();
    await flush([
      { role: "user", content: relay, timestamp: 1 },
      { role: "assistant", content: "Will do.", timestamp: 2 },
    ]);
    expect(recorded).toEqual([
      { peerId: "agent-atlas", content: "Deploy finished; please tell the team." },
      { peerId: "agent-main", content: "Will do." },
    ]);
    expect((session.addPeers.mock.calls[0][0] as Array<[string]>).map(([id]) => id)).toContain("agent-atlas");
  });

  it("skips a relay with no source agent, and keeps one marked isUser=true as the human's", async () => {
    const anonymous = recordingState();
    await anonymous.flush([
      { role: "user", content: "[Inter-session message] sourceTool=webhook isUser=false\nsome tool output", timestamp: 1 },
      { role: "assistant", content: "noted", timestamp: 2 },
    ]);
    expect(anonymous.recorded.map((r) => r.peerId)).toEqual(["agent-main"]);

    const human = recordingState();
    await human.flush([
      {
        role: "user",
        content:
          "[Inter-session message] sourceSession=agent:main:main isUser=true\nThis content was routed by OpenClaw from another session or internal tool.\nremind me at 5",
        timestamp: 1,
      },
    ]);
    expect(human.recorded).toEqual([{ peerId: "owner", content: "remind me at 5" }]);
  });
});

describe("sessions saved by 1.7.0 and earlier (addPeers doesn't update existing members)", () => {
  function withMembers(existingMeta: Record<string, unknown>) {
    const ctx = recordingState(existingMeta);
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
    return { ...ctx, configs, peers: session.peers as ReturnType<typeof vi.fn> };
  }

  it("turns observeOthers off for every member once, then marks the session", async () => {
    const { flush, configs, session, peers } = withMembers({ openclawSessionKey: "agent:main:main" });
    await flush([{ role: "user", content: "hello again", timestamp: 1 }]);
    expect(configs["agent-main"]).toEqual({ observeMe: true, observeOthers: false });
    expect(configs["agent-parent"]).toEqual({ observeMe: false, observeOthers: false });
    expect(session.metadata.peerObservation).toBe("own");

    peers.mockClear();
    await flush([{ role: "user", content: "and again", timestamp: 2 }]);
    expect(peers).not.toHaveBeenCalled();
  });

  it("leaves a new session alone (its members were added with the 1.8.0 flags)", async () => {
    const { flush, session, peers } = withMembers({});
    await flush([{ role: "user", content: "first ever", timestamp: 1 }]);
    expect(peers).not.toHaveBeenCalled();
    expect(session.metadata.peerObservation).toBe("own");
  });
});
