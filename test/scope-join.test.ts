import { beforeEach, describe, expect, it, vi } from "vitest";
import { honchoSessionName, type SessionNameContext } from "../session-name.js";
import { flushMessages, resetScopeJoinForTest } from "../hooks/capture.js";
import type { PluginState } from "../state.js";

/** A key below workspace level: Honcho answers `scopes` with 401 (review on #173). */
class ScopeDenied extends Error {
  status = 401;
  constructor() {
    super("Scope membership requires a workspace-level key");
  }
}

function createState(scopeError: Error) {
  const saved: string[] = [];
  const session = {
    metadata: {} as Record<string, unknown>,
    getMetadata: vi.fn(async () => session.metadata),
    setMetadata: vi.fn(async (next: Record<string, unknown>) => {
      session.metadata = next;
    }),
    addPeers: vi.fn(async () => undefined),
    addMessages: vi.fn(async (msgs: Array<{ text: string }>) => {
      saved.push(...msgs.map((m) => m.text));
    }),
  };
  const sessionCalls: Array<{ id: string; scoped: boolean }> = [];
  const makePeer = (id: string) => ({ id, message: (text: string) => ({ peerId: id, text }) });
  const state = {
    forAgent() { return this; },
    cfg: { noisePatterns: [], peerName: "owner" },
    honcho: {
      session: vi.fn(async (id: string, opts?: { scopes?: string[] }) => {
        sessionCalls.push({ id, scoped: Boolean(opts?.scopes) });
        if (opts?.scopes) throw scopeError;
        session.metadata = sessionCalls.filter((c) => c.id === id).length > 1 ? session.metadata : {};
        return session;
      }),
    },
    turnProvenance: new Map(),
    ensureInitialized: vi.fn(async () => undefined),
    getAgentPeer: vi.fn(async () => makePeer("agent-main")),
    getParticipantPeer: vi.fn(async () => makePeer("owner")),
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, record: vi.fn() },
    sessionName: (c: SessionNameContext) => honchoSessionName(c),
  } as unknown as PluginState;
  return { state, saved, sessionCalls };
}

function logger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const turn = (text: string) => [
  { role: "user", content: text, timestamp: 1 },
  { role: "assistant", content: `re: ${text}`, timestamp: 2 },
];

describe("scope join is best effort", () => {
  beforeEach(() => resetScopeJoinForTest());

  it("a 401 on scopes still saves the messages, warns once, and isn't retried", async () => {
    const { state, saved, sessionCalls } = createState(new ScopeDenied());
    const log = logger();
    const api = { logger: log } as never;

    await flushMessages(api, state, turn("first"), { sessionKey: "agent:main:main", sessionId: "s1", agentId: "main" });
    // A second, new session in the same process: the join is not tried again.
    await flushMessages(api, state, turn("second"), { sessionKey: "agent:main:main", sessionId: "s2", agentId: "main" });

    expect(saved).toEqual(["first", "re: first", "second", "re: second"]);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0][0])).toContain("workspace-level key");
    expect(sessionCalls.filter((c) => c.scoped)).toHaveLength(1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("another failure (network) also saves the messages and warns once", async () => {
    const { state, saved } = createState(new Error("fetch failed"));
    const log = logger();
    const api = { logger: log } as never;

    await flushMessages(api, state, turn("a"), { sessionKey: "agent:main:main", sessionId: "s1", agentId: "main" });
    await flushMessages(api, state, turn("b"), { sessionKey: "agent:main:main", sessionId: "s2", agentId: "main" });

    expect(saved).toEqual(["a", "re: a", "b", "re: b"]);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
  });
});
