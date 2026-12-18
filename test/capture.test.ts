import { describe, expect, it, vi } from "vitest";
import { honchoSessionName, provenanceKey, type SessionNameContext } from "../session-name.js";
import { flushMessages, registerCaptureHook } from "../hooks/capture.js";
import { registerSubagentHooks } from "../hooks/subagent.js";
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
      peer: vi.fn(async (id: string) => ({ id, message: (text: string) => ({ text }) })),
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
    isParticipantPeerId: (id: string) => id === ownerPeer.id,
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, baseOf: (id: string) => id, record: vi.fn() },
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

  it("classifies subagent sessions in the metadata block", async () => {
    {
      const { state, session } = createMockState();
      const api = { logger: loggerStub() } as never;
      await flushMessages(
        api,
        state,
        [{ role: "user", content: "spawn", timestamp: 1 }],
        { sessionKey: "agent:main:subagent:research-1", agentId: "main" },
      );
      expect(session.metadata.sessionClass).toBe("subagent");
      expect(session.metadata.isSubagent).toBe(true);
    }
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
    addPeers: vi.fn(async (_peers: Array<[string, unknown]>) => undefined),
    addMessages: vi.fn(async (batch: Recorded[]) => {
      recorded.push(...batch);
    }),
  };
  const openSession = vi.fn(async (_id: string, _options?: { scopes?: string[] }) => session);
  const getParticipantPeer = vi.fn(async (sender?: string) => peer(sender ?? "owner"));
  const state = {
    cfg: { noisePatterns: [], peerName: "owner", workspaceId: "openclaw", baseUrl: "https://api.honcho.dev" },
    honcho: { session: openSession, peer: vi.fn(async (id: string) => peer(id)) },
    turnProvenance: new Map(),
    ensureInitialized: vi.fn(async () => undefined),
    getAgentPeer: vi.fn(async (id = "main") => peer(`agent-${id}`)),
    getParticipantPeer,
    // The configured peer for agent "shared" is also a known human alias.
    isParticipantPeerId: (id: string) => id === "owner" || id === "human-alice" || id === "agent-shared",
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, baseOf: (id: string) => id, record: vi.fn() },
    sessionName: (c: SessionNameContext) => honchoSessionName(c),
  } as unknown as PluginState;
  const flush = (messages: unknown[]) =>
    flushMessages({ logger: loggerStub() } as never, state, messages, { sessionKey: "agent:main:main", agentId: "main" });
  return { state, session, recorded, flush, openSession, getParticipantPeer };
}

describe("direct child capture", () => {
  const child = { sessionKey: "agent:main:subagent:child", sessionId: "child-session", agentId: "main" };
  const task = "Summarize the release notes.";
  const reply = "The release notes are summarized.";
  const transcript = [
    {
      role: "user",
      content: [
        "[Subagent Context] You are running as a subagent (depth 1/1). Results auto-announce to your requester; do not busy-poll for status.",
        "[Subagent Task]",
        task,
        "Begin. Execute the assigned task to completion.",
      ].join("\n\n"),
      timestamp: 1,
    },
    { role: "assistant", content: reply, timestamp: 2 },
  ];

  function setup() {
    const fixture = recordingState();
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const api = { logger: loggerStub(), on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler) };
    registerSubagentHooks(api as never);
    registerCaptureHook(api as never, fixture.state);
    return {
      ...fixture,
      spawn: (parent: string, runId: string) => handlers.get("subagent_spawned")!(
        { childSessionKey: child.sessionKey, agentId: child.agentId, mode: "session", threadRequested: true, runId },
        { childSessionKey: child.sessionKey, requesterSessionKey: `agent:${parent}:main`, runId },
      ),
      finish: (runId: string, messages = transcript, senderId?: string) => handlers.get("agent_end")!(
        { success: true, runId, messages }, { ...child, runId, senderId },
      ),
      logger: api.logger,
    };
  }

  it.each([
    { scenario: "a run-matched distinct parent", parent: "planner", spawnRun: "child-run", expectedParent: "agent-planner" },
    { scenario: "a same-agent parent and no provenance", parent: "main", spawnRun: "child-run", expectedParent: undefined },
    { scenario: "a distinct parent from another run", parent: "planner", spawnRun: "other-run", expectedParent: undefined },
    { scenario: "a run-matched parent whose peer is a human alias", parent: "shared", spawnRun: "child-run", expectedParent: undefined },
  ])("retains the task and reply without human attribution for $scenario", async ({ parent, spawnRun, expectedParent }) => {
    const { spawn, finish, recorded, session, openSession, getParticipantPeer, logger } = setup();
    await spawn(parent, spawnRun);
    await finish("child-run");

    expect(logger.error).not.toHaveBeenCalled();
    expect(recorded).toEqual([
      { peerId: expectedParent ?? expect.any(String), content: expect.stringContaining(task) },
      { peerId: "agent-main", content: reply },
    ]);
    expect(recorded[0].peerId).not.toBe("owner");
    if (!expectedParent) expect(recorded[0].peerId).not.toBe(`agent-${parent}`);
    expect(getParticipantPeer).not.toHaveBeenCalled();
    const members = session.addPeers.mock.calls.flatMap(([peers]) => peers.map(([id]) => id));
    expect(members).toEqual(expect.arrayContaining(recorded.map(({ peerId }) => peerId)));
    expect(members).not.toContain("owner");
    if (!expectedParent && parent !== child.agentId) expect(members).not.toContain(`agent-${parent}`);
    expect(openSession.mock.calls.flatMap(([, opts]) => opts?.scopes ?? [])).toEqual([]);
    expect(session.metadata).not.toHaveProperty("participantSenderId");
  });

  it("does not treat stale cached human provenance as proof of a human child turn", async () => {
    const { state, finish, recorded, session, getParticipantPeer, logger } = setup();
    const earlierRun = { ...child, runId: "prior-human-run" };
    state.turnProvenance.set(provenanceKey(earlierRun), { kind: "external_user" });

    await finish("child-run", transcript, "human-alice");

    expect(logger.error).not.toHaveBeenCalled();
    expect(recorded.map(({ content }) => content)).toEqual([expect.stringContaining(task), reply]);
    expect(getParticipantPeer).not.toHaveBeenCalled();
    expect(session.metadata).not.toHaveProperty("participantSenderId");
  });

  it("keeps a verified human follow-up in a separate lane", async () => {
    const { spawn, finish, recorded, openSession, getParticipantPeer, logger } = setup();
    await spawn("main", "child-run");
    await finish("child-run");
    expect(logger.error).not.toHaveBeenCalled();
    const machineId = openSession.mock.calls[0]?.[0];
    expect(machineId).toEqual(expect.any(String));
    openSession.mockClear();
    recorded.length = 0;

    const followUp = {
      role: "user",
      content: "Which changes affect me?",
      timestamp: 3,
      provenance: { kind: "external_user" },
    };
    await finish("human-run", [...transcript, followUp], "human-alice");

    expect(logger.error).not.toHaveBeenCalled();
    expect(recorded).toEqual([{ peerId: "human-alice", content: followUp.content }]);
    expect(getParticipantPeer).toHaveBeenLastCalledWith("human-alice");
    const humanId = openSession.mock.calls[0]?.[0];
    expect(humanId).toEqual(expect.any(String));
    expect(humanId).not.toBe(machineId);
  });
});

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
