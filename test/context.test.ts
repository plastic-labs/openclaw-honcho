import { mkdtempSync, rmSync } from "node:fs";
import { honchoSessionName, provenanceKey, type SessionNameContext } from "../session-name.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerContextHook } from "../hooks/context.js";
import { createPluginState, type PluginState } from "../state.js";

type Handler = (event: unknown, ctx: unknown) => Promise<{ appendSystemContext?: string } | undefined>;

function hookFor(state: PluginState): Handler {
  let handler: Handler | undefined;
  registerContextHook(
    {
      on: (name: string, fn: Handler) => {
        if (name === "before_prompt_build") handler = fn;
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never,
    state,
  );
  return handler!;
}

function mockState(cards: Record<string, string[] | null> = { owner: ["Likes tea", "Lives in Lisbon"] }) {
  const peers = new Map<string, { id: string; card: ReturnType<typeof vi.fn> }>();
  const peer = (id: string) => {
    if (!peers.has(id)) peers.set(id, { id, card: vi.fn(async () => cards[id] ?? null) });
    return peers.get(id)!;
  };
  const state = {
    cfg: { noisePatterns: [], peerName: "owner", workspaceId: "w", baseUrl: "b" },
    honcho: { session: vi.fn(), chat: vi.fn() },
    turnProvenance: new Map(),
    ensureInitialized: vi.fn(async () => undefined),
    getAgentPeer: vi.fn(async () => ({ id: "agent-main", chat: vi.fn() })),
    getParticipantPeer: vi.fn(async (sender?: string) => peer(sender ?? "owner")),
    resolveSessionParticipantPeer: vi.fn(async () => peer("owner")),
    resolveDefaultAgentId: vi.fn(() => "main"),
    sessionAliases: { rootOf: (id: string) => id, record: vi.fn() },
    sessionName: (c: SessionNameContext) => honchoSessionName(c),
  } as unknown as PluginState;
  return { state, peer };
}

describe("context hook: peer card once per session, no per-turn context()", () => {
  it("fetches the card on the first turn and re-adds it from memory on later turns", async () => {
    const { state, peer } = mockState();
    const hook = hookFor(state);
    const ctx = { sessionKey: "agent:main:main", agentId: "main" };

    const first = await hook({ prompt: "first message" }, ctx);
    const second = await hook({ prompt: "second message" }, ctx);
    const third = await hook({ prompt: "third message" }, ctx);

    expect(first?.appendSystemContext).toContain("- Likes tea");
    expect(first?.appendSystemContext).toContain("What Honcho knows about owner");
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(peer("owner").card).toHaveBeenCalledTimes(1);
    // No session is opened and no dialectic runs before a prompt.
    expect(state.honcho.session).not.toHaveBeenCalled();
    expect(state.honcho.chat).not.toHaveBeenCalled();
  });

  it("fetches a card per participant in DM sessions", async () => {
    const { state, peer } = mockState({ alice: ["Allergic to cats"], bob: null });
    const hook = hookFor(state);
    const alice = await hook({ prompt: "hi there" }, { sessionKey: "agent:main:telegram:direct:1", agentId: "main", senderId: "alice" });
    const bob = await hook({ prompt: "hi there" }, { sessionKey: "agent:main:telegram:direct:2", agentId: "main", senderId: "bob" });
    expect(alice?.appendSystemContext).toContain("Allergic to cats");
    expect(bob).toBeUndefined();
    expect(peer("alice").card).toHaveBeenCalledTimes(1);
    expect(peer("bob").card).toHaveBeenCalledTimes(1);
    // An empty card is remembered too.
    await hook({ prompt: "again" }, { sessionKey: "agent:main:telegram:direct:2", agentId: "main", senderId: "bob" });
    expect(peer("bob").card).toHaveBeenCalledTimes(1);
  });

  it("adds no peer card in group chats", async () => {
    const { state, peer } = mockState({ alice: ["Private fact"] });
    const hook = hookFor(state);
    for (const sessionKey of [
      "agent:main:telegram:group:-100123",
      "agent:main:discord:channel:987",
      "agent:main:slack:channel:C1:thread:171",
    ]) {
      const result = await hook({ prompt: "what do you know about me?" }, { sessionKey, agentId: "main", senderId: "alice" });
      expect(result).toBeUndefined();
    }
    expect(peer("alice").card).not.toHaveBeenCalled();
    expect(state.getParticipantPeer).not.toHaveBeenCalled();
  });

  it("does nothing for cron, heartbeat and active-memory recall runs", async () => {
    const { state } = mockState();
    const hook = hookFor(state);
    const runs = [
      { sessionKey: "agent:main:cron:job-1:run:r-1", agentId: "main" },
      { sessionKey: "agent:main:main", agentId: "main", trigger: "heartbeat" },
      { sessionKey: "agent:main:main", agentId: "main", inputProvenance: { kind: "internal_system" } },
      { sessionKey: "agent:main:telegram:direct:111:active-memory:0123456789ab", agentId: "main" },
    ];
    for (const ctx of runs) expect(await hook({ prompt: "Job ID: abc | Received: Tuesday" }, ctx)).toBeUndefined();
    expect(state.ensureInitialized).not.toHaveBeenCalled();
    expect(state.getParticipantPeer).not.toHaveBeenCalled();
  });
});

/* ── The same, counted at the network ─────────────────────────────────── */

describe("context hook against the real plugin state", () => {
  let home = "";
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "openclaw-honcho-ctx-"));
    for (const k of ["HOME", ...Object.keys(process.env).filter((k) => k.startsWith("HONCHO_"))]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.HOME = home;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("makes no Honcho request on any turn after the first", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const payload = url.endsWith("/card")
          ? { peer_card: ["Likes tea"] }
          : {
              id: body.id ?? "openclaw",
              workspace_id: "openclaw",
              metadata: body.metadata ?? {},
              configuration: {},
              created_at: "2026-12-07T00:00:00Z",
            };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const api = {
      pluginConfig: { apiKey: "hc-test", baseUrl: "http://honcho.test" },
      config: { agents: { list: [] } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const state = createPluginState(api as never);
    const hook = hookFor(state);
    const ctx = { sessionKey: "agent:main:main", agentId: "main" };

    const first = await hook({ prompt: "first message" }, ctx);
    expect(first?.appendSystemContext).toContain("Likes tea");
    const firstTurnRequests = requests.length;
    expect(requests.some((r) => r.endsWith("/peers/owner/card"))).toBe(true);
    expect(requests.some((r) => /\/context$|\/chat$/.test(r))).toBe(false);

    const second = await hook({ prompt: "second message" }, ctx);
    const third = await hook({ prompt: "third message" }, ctx);
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(requests.length).toBe(firstTurnRequests);
  });
});
