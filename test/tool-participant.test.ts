import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginState, type PluginState } from "../state.js";
import { registerAskTool } from "../tools/ask.js";
import { registerContextTool } from "../tools/context.js";
import { registerMessageSearchTool } from "../tools/message-search.js";
import { registerSearchTool } from "../tools/search.js";
import { registerSessionTool } from "../tools/session.js";

/**
 * Real plugin state over a fake Honcho, so participant resolution runs the
 * same code the gateway does.
 */
const fake = vi.hoisted(() => ({ honcho: undefined as unknown }));
vi.mock("../honcho-client.js", () => ({ createHonchoClient: () => fake.honcho }));

const GROUP_KEY = "agent:main:telegram:group:-100123456";

function makePeer(id: string) {
  const peer = {
    id,
    metadata: { channelPeerId: id },
    card: vi.fn(async () => ["fact"]),
    representation: vi.fn(async () => "rep"),
    search: vi.fn(async () => []),
    chat: vi.fn(async () => "answer"),
    getMetadata: vi.fn(async () => peer.metadata),
    setMetadata: vi.fn(async () => undefined),
  };
  return peer;
}

/** A group where Bob (222) spoke last, so session metadata names him. */
function setup() {
  const peers = new Map([makePeer("111"), makePeer("222")].map((p) => [p.id, p]));
  const session = {
    getMetadata: vi.fn(async () => ({ participantSenderId: "222" })),
    setMetadata: vi.fn(async () => undefined),
    context: vi.fn(async () => ({ summary: undefined, peerCard: undefined, peerRepresentation: undefined, messages: [] })),
  };
  let wsMeta: Record<string, unknown> = {};
  fake.honcho = {
    getMetadata: vi.fn(async () => wsMeta),
    setMetadata: vi.fn(async (m: Record<string, unknown>) => { wsMeta = m; }),
    peer: vi.fn(async (id: string) => {
      let p = peers.get(id);
      if (!p) peers.set(id, (p = makePeer(id)));
      return p;
    }),
    peers: vi.fn(async () => [...peers.values()]),
    session: vi.fn(async () => session),
    search: vi.fn(async () => []),
  };
  writeFileSync(
    process.env.OPENCLAW_HONCHO_PEERS_FILE!,
    JSON.stringify({ version: 1, defaultUnknownPolicy: "per-sender", peers: { "111": "111", "222": "222" } }),
  );
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const state = createPluginState({ pluginConfig: { baseUrl: "http://x" }, logger, config: {} } as never);
  return { state, session, peers };
}

function tool(register: (api: never, state: PluginState) => void, state: PluginState, toolCtx: Record<string, unknown>) {
  let t: any;
  register({ registerTool: (factory: (ctx: unknown) => unknown) => { t = factory(toolCtx); } } as never, state);
  return t as { execute: (id: string, params: Record<string, unknown>) => Promise<any> };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "oc-honcho-peers-"));
  process.env.OPENCLAW_HONCHO_PEERS_FILE = path.join(dir, "openclaw-peers.json");
  // Keep the developer's real ~/.honcho/config.json (peerName) out of the owner peer id.
  process.env.HONCHO_CONFIG_PATH = path.join(dir, "no-honcho-config.json");
  delete process.env.HONCHO_PEER_NAME;
});
afterEach(() => {
  delete process.env.OPENCLAW_HONCHO_PEERS_FILE;
  delete process.env.HONCHO_CONFIG_PATH;
  rmSync(dir, { recursive: true, force: true });
});

describe("tools read the requester's own memory", () => {
  it("every tool targets the sender of the current message, not whoever spoke last", async () => {
    const { state, session, peers } = setup();
    const aliceTurn = { sessionKey: GROUP_KEY, agentId: "main", requesterSenderId: "111" };

    await tool(registerSessionTool, state, aliceTurn).execute("id", {});
    await tool(registerAskTool, state, aliceTurn).execute("id", { query: "q" });
    await tool(registerContextTool, state, aliceTurn).execute("id", {});
    await tool(registerSearchTool, state, aliceTurn).execute("id", { query: "hike" });
    await tool(registerMessageSearchTool, state, aliceTurn).execute("id", { query: "hike", from: "user" });

    const alice = peers.get("111")!;
    const bob = peers.get("222")!;
    expect(session.context.mock.calls[0][0].peerTarget.id).toBe("111");
    // The user's own view: no agent perspective, no `target`.
    expect(session.context.mock.calls[0][0]).not.toHaveProperty("peerPerspective");
    expect(alice.chat).toHaveBeenCalledTimes(1);
    expect(alice.chat.mock.calls[0][0]).toBe("q");
    expect(alice.chat.mock.calls[0][1]).not.toHaveProperty("target");
    expect(bob.chat).not.toHaveBeenCalled();
    expect(alice.card).toHaveBeenCalled();
    expect(alice.representation).toHaveBeenCalled();
    expect(alice.search).toHaveBeenCalled();
    expect(bob.card).not.toHaveBeenCalled();
    expect(bob.representation).not.toHaveBeenCalled();
    expect(bob.search).not.toHaveBeenCalled();
    // No tool needs the agent peer any more: none reads from its perspective.
    expect([...peers.keys()].sort()).toEqual(["111", "222", "owner"]);
  });

  it("an operator turn from the TUI reads owner, where capture files it", async () => {
    const { state, session } = setup();
    await tool(registerSessionTool, state, { sessionKey: GROUP_KEY, agentId: "main", senderIsOwner: true }).execute("id", {});
    expect(session.context.mock.calls[0][0].peerTarget.id).toBe("owner");
  });
});

describe("tool results", () => {
  it("returns a stable empty Code Mode payload when a session has no sections", async () => {
    const { state } = setup();
    const result = await tool(registerSessionTool, state, {
      sessionKey: GROUP_KEY,
      agentId: "main",
      requesterSenderId: "111",
    }).execute("id", {});

    expect(result.details).toMatchObject({
      messageCount: 0,
      hasSummary: false,
      summary: null,
      peerCard: [],
      representation: null,
      messages: [],
    });
  });

  it("carry the payload in details, the only part Code Mode hands the model", async () => {
    const { state, peers } = setup();
    const aliceTurn = { sessionKey: GROUP_KEY, agentId: "main", requesterSenderId: "111" };
    const representation = "EXPLICIT:\n\n1. [2026-01-01 00:00:00] likes hiking\n2. [2026-01-01 00:00:00] has a dog\n\nDEDUCTIVE:\n\n1. [2026-01-01 00:00:00] goes outdoors\n    - likes hiking\n";
    peers.get("111")!.representation.mockResolvedValue(representation);

    const context = await tool(registerContextTool, state, aliceTurn).execute("id", {});
    const search = await tool(registerSearchTool, state, aliceTurn).execute("id", { query: "hike" });
    const ask = await tool(registerAskTool, state, aliceTurn).execute("id", { query: "q" });

    expect(context.details.facts).toEqual(["fact"]);
    expect(search.details).toMatchObject({ resultCount: 3, representation });
    expect(ask.details.answer).toBe("answer");
  });
});

describe("honcho_ask scope", () => {
  const turn = { sessionKey: GROUP_KEY, agentId: "main", requesterSenderId: "111" };

  it("whole memory by default; a scope is cleaned like session scopes; several work", async () => {
    const { state, peers } = setup();
    const ask = tool(registerAskTool, state, turn);
    await ask.execute("id", { query: "q" });
    await ask.execute("id", { query: "q", scope: " My Repo " });
    await ask.execute("id", { query: "q", scope: ["My Repo", "Laptop.Local", "  ", "my-repo"] });
    const calls = peers.get("111")!.chat.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
    expect(calls[0][1]).toEqual({ reasoningLevel: "low" });
    expect(calls[1][1]).toEqual({ scope: "my-repo", reasoningLevel: "low" });
    expect(calls[2][1]).toEqual({ scope: ["my-repo", "laptop-local"], reasoningLevel: "low" });
  });

  it("a key that can't ask scoped questions gets a message to ask without scope, not an error", async () => {
    const { state, peers } = setup();
    const denied = Object.assign(new Error("`scope` requires a workspace- or admin-level key"), { status: 401 });
    peers.get("111")!.chat.mockRejectedValueOnce(denied as never);
    const res = await tool(registerAskTool, state, turn).execute("id", { query: "q", scope: "my-repo" });
    expect(res.content[0].text).toMatch(/workspace-level Honcho key.*without `scope`/);
    expect(res.details.keyLevelDenied).toBe(true);
  });

  it("other failures still throw, and so does a key-level refusal without a scope", async () => {
    const { state, peers } = setup();
    const ask = tool(registerAskTool, state, turn);
    peers.get("111")!.chat.mockRejectedValueOnce(Object.assign(new Error("JWT expired"), { status: 401 }) as never);
    await expect(ask.execute("id", { query: "q", scope: "my-repo" })).rejects.toThrow("JWT expired");
    peers.get("111")!.chat.mockRejectedValueOnce(Object.assign(new Error("not permissioned"), { status: 403 }) as never);
    await expect(ask.execute("id", { query: "q" })).rejects.toThrow("not permissioned");
  });
});
