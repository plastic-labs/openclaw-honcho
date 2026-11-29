import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginState } from "../state.js";
import { honchoConfigSchema, resolveForAgent } from "../config.js";
import { flushMessages } from "../hooks/capture.js";
import { registerTelemetryHook } from "../hooks/telemetry.js";
import { registerContextHook } from "../hooks/context.js";
import { subagentParentMap } from "../hooks/subagent.js";
import { registerAskTool } from "../tools/ask.js";
import { registerContextTool } from "../tools/context.js";
import { registerSearchTool } from "../tools/search.js";
import { registerMessageSearchTool } from "../tools/message-search.js";
import { registerSessionTool } from "../tools/session.js";
import { registerWorkspaceChatTool } from "../tools/workspace-chat.js";
import { registerMemoryPassthrough } from "../tools/memory-passthrough.js";
import { buildSessionKey } from "../helpers.js";
import { resolveUploadTarget } from "../commands/upload.js";

const fake = vi.hoisted(() => ({ calls: [] as string[], clients: new Map<string, any>(), fail: "" }));
vi.mock("../honcho-client.js", () => ({
  refreshTelemetryHeaders: (client: any) => fake.calls.push(client.testWorkspace + ":telemetry"),
  createHonchoClient: (cfg: any) => {
    const ws = cfg.workspaceId;
    const record = (op: string, value: any) => vi.fn(async () => {
      fake.calls.push(ws + ":" + op);
      if (fake.fail === ws) throw new Error("workspace unavailable");
      return value;
    });
    const peers = new Map<string, any>();
    const session = {
      id: "synthetic-session",
      getMetadata: record("session-metadata", {}), setMetadata: record("session-write", undefined),
      addPeers: record("add-peers", undefined), addMessages: record("capture", undefined),
      context: record("context", { peerCard: [ws], peerRepresentation: ws, messages: [] }),
      search: record("session-search", []), uploadFile: record("upload", undefined),
    };
    const client = {
      workspaceId: ws, http: { baseURL: cfg.baseUrl, apiKey: cfg.apiKey, defaultHeaders: {} },
      getMetadata: record("metadata", {}), setMetadata: record("metadata-write", undefined),
      peers: record("peers", []), session: record("session", session),
      search: record("search", []), chat: record("workspace-chat", ws),
      peer: vi.fn(async (id: string) => {
        fake.calls.push(ws + ":peer:" + id);
        if (!peers.has(id)) peers.set(id, {
          id, message: (content: string) => ({ peerId: id, content }),
          getMetadata: record("peer-metadata", {}), setMetadata: record("peer-write", undefined),
          card: record("card", [ws]), representation: record("representation", ws),
          chat: record("ask", ws), search: record("peer-search", []), sessions: record("member-sessions", [session]),
        });
        return peers.get(id);
      }),
      testSession: session, testWorkspace: ws,
    };
    fake.clients.set(ws, client);
    return client;
  },
}));

let dir: string;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
function setup() {
  return createPluginState({ logger, config: {}, pluginConfig: {
    apiKey: "test", baseUrl: "http://fake.invalid", workspaceId: "fallback",
    agents: { main: { workspaceId: "workspace-a", agentPeerId: "companion" }, assistant: { workspaceId: "workspace-b" } },
  } } as never);
}
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "honcho-isolation-"));
  vi.stubEnv("OPENCLAW_HONCHO_PEERS_FILE", path.join(dir, "peers.json"));
  vi.stubEnv("HONCHO_CONFIG_PATH", path.join(dir, "absent.json"));
  vi.stubEnv("HONCHO_PEER_NAME", "owner");
  vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
    const ws = url.pathname.split("/")[3];
    if (!["workspace-a", "workspace-b"].includes(ws)) throw new Error("Unexpected destination");
    fake.calls.push(ws + ":filtered-transport");
    if (fake.fail === ws) throw new Error("workspace unavailable");
    return Response.json(url.pathname.endsWith("/sessions") ? { items: [{ id: "synthetic-session" }], pages: 1 } : []);
  }));
  fake.calls = []; fake.clients.clear(); fake.fail = "";
});
afterEach(() => { subagentParentMap.clear(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(dir, { recursive: true, force: true }); });

it.each([["main", "workspace-a"], ["assistant", "workspace-b"]])("routes capture, automatic context, every tool and uploads for %s exclusively to %s", async (agentId, workspace) => {
  const state = setup();
  const ctx = { agentId, sessionKey: "agent:" + agentId + ":main", senderIsOwner: true };
  await flushMessages({ logger } as never, state, [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }], ctx);
  let hook: any;
  registerContextHook({ logger, on: (_n: string, fn: any) => { hook = fn; } } as never, state);
  expect((await hook({ prompt: "hello again" }, ctx)).appendSystemContext).toContain(workspace);
  const tools: any[] = [];
  const api = { registerTool: (factory: any) => tools.push(factory(ctx)) };
  for (const register of [registerAskTool, registerContextTool, registerSearchTool, registerMessageSearchTool, registerSessionTool, registerWorkspaceChatTool, registerMemoryPassthrough]) register(api as never, state);
  expect(tools.map((t) => t.name).sort()).toEqual(["honcho_ask", "honcho_context", "honcho_search_conclusions", "honcho_search_messages", "honcho_session", "honcho_workspace_chat", "memory_get", "memory_search"].sort());
  for (const tool of tools) {
    const result = await tool.execute("id", { query: "q", path: "sessions/example.txt" });
    expect(result.details?.disabled).not.toBe(true);
    if (tool.name === "honcho_context") await tool.execute("id", { detail: "full" });
    if (tool.name === "honcho_search_messages") for (const from of ["user", "agent"]) await tool.execute("id", { query: "q", from });
  }
  for (const peer of ["owner", "agent"] as const) {
    const target = await resolveUploadTarget(state, agentId, peer);
    await target.session.uploadFile({ filename: "fake.md", content: Buffer.from("synthetic"), content_type: "text/markdown" }, target.targetPeer, {});
  }
  expect(fake.calls.length).toBeGreaterThan(20);
  expect(fake.calls.every((call) => call.startsWith(workspace + ":"))).toBe(true);
  expect(fake.calls).toContain(workspace + ":capture");
  expect(fake.calls).toContain(workspace + ":upload");
  expect(fake.calls).toContain(workspace + ":context");
  if (agentId === "main") expect(fake.calls).toContain("workspace-a:peer:companion");
});

it("fails closed for missing/conflicting identity and unavailable workspaces", async () => {
  const state = setup();
  expect(() => state.getAgentContext()).toThrow(/identity/);
  expect(() => state.getAgentContext("main", "agent:assistant:main")).toThrow(/identity/);
  fake.fail = "workspace-b";
  await expect(flushMessages({ logger } as never, state, [{ role: "user", content: "private" }], { agentId: "assistant" })).rejects.toThrow(/unavailable/);
  expect(fake.calls.every((call) => call.startsWith("workspace-b:"))).toBe(true);
});

it("does not give a cross-workspace parent observer access to a child's capture", async () => {
  const state = setup();
  const sessionKey = "agent:assistant:subagent:child";
  subagentParentMap.set(sessionKey, "main");
  await flushMessages({ logger } as never, state, [{ role: "user", content: "private" }], { agentId: "assistant", sessionKey });
  expect(fake.calls.every((call) => call.startsWith("workspace-b:"))).toBe(true);
  expect(fake.clients.get("workspace-b").testSession.addPeers.mock.calls[0][0].map((p: any) => p[0])).not.toContain("companion");
});

it("isolates peers files and provenance while deduplicating clients for equal destinations", () => {
  const state = setup();
  const main = state.getAgentContext("main"), assistant = state.getAgentContext("assistant");
  expect(main.peersPersister.filePath).not.toBe(assistant.peersPersister.filePath);
  expect(main.turnProvenance).not.toBe(assistant.turnProvenance);
  expect(state.getAgentContext("unknown").cfg.workspaceId).toBe("fallback");
  expect(state.getAgentContext("other").honcho).toBe(state.getAgentContext("unknown").honcho);
});

it("rejects malformed overrides rather than inheriting a global workspace", () => {
  for (const override of [{ workspaceId: "" }, { workspaceId: " " }, { timeoutMs: -1 }, { typo: "x" }]) {
    expect(() => honchoConfigSchema.parse({ apiKey: "test", agents: { assistant: override } })).toThrow();
  }
  const cfg = honchoConfigSchema.parse({ apiKey: "test", agents: { assistant: { crossSessionSearch: false, disableDefaultNoisePatterns: true, noisePatterns: ["SKIP"] } } });
  expect(resolveForAgent(cfg, "assistant").noisePatterns).toEqual(["SKIP"]);
  expect(resolveForAgent(cfg, "assistant").crossSessionSearch).toBe(false);
});

it("infers the agent from trusted session identity, including compatibility tools", async () => {
  const state = setup();
  expect(state.getAgentContext(undefined, "agent:assistant:main").cfg.workspaceId).toBe("workspace-b");
  const tools: any[] = [];
  registerMemoryPassthrough({ registerTool: (factory: any) => tools.push(factory({ sessionKey: "agent:assistant:main" })) } as never, state);
  const result = await tools[0].execute("id", { query: "q" });
  expect(result.details.disabled).not.toBe(true);
  expect(fake.calls.length).toBeGreaterThan(0);
  expect(fake.calls.every((call) => call.startsWith("workspace-b:"))).toBe(true);
});

it("does not attribute cross-workspace inter-session input to a foreign peer", async () => {
  const state = setup();
  await expect(flushMessages({ logger } as never, state, [{ role: "user", content: "private" }], {
    agentId: "assistant", sessionKey: "agent:assistant:main",
    inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" },
  })).rejects.toThrow(/across Honcho workspaces/);
  expect(fake.calls.every((call) => call.startsWith("workspace-b:"))).toBe(true);
  expect(fake.clients.get("workspace-b").testSession.addMessages).not.toHaveBeenCalled();
});

it("keeps warmed contexts isolated while tools interleave on the same plugin state", async () => {
  const state = setup();
  await state.getAgentContext("main").ensureInitialized();
  await state.getAgentContext("assistant").ensureInitialized();
  const registers = [registerAskTool, registerContextTool, registerSearchTool, registerMessageSearchTool, registerSessionTool, registerWorkspaceChatTool, registerMemoryPassthrough];
  for (const agentId of ["main", "assistant", "main"]) {
    const workspace = agentId === "main" ? "workspace-a" : "workspace-b";
    const tools: any[] = [];
    for (const register of registers) register({ registerTool: (factory: any) => tools.push(factory({ agentId, sessionKey: "agent:" + agentId + ":main", senderIsOwner: true })) } as never, state);
    fake.calls = [];
    await Promise.all(tools.map((t) => t.execute("id", { query: "q", path: "sessions/example.txt" })));
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((call) => call.startsWith(workspace + ":"))).toBe(true);
  }
});

it("every tool fails closed before any SDK access on conflicting identity", async () => {
  const state = setup();
  const tools: any[] = [];
  for (const register of [registerAskTool, registerContextTool, registerSearchTool, registerMessageSearchTool, registerSessionTool, registerWorkspaceChatTool, registerMemoryPassthrough]) {
    register({ registerTool: (factory: any) => tools.push(factory({ agentId: "main", sessionKey: "agent:assistant:main" })) } as never, state);
  }
  for (const tool of tools) {
    if (tool.name.startsWith("memory_")) {
      expect((await tool.execute("id", { query: "q", path: "sessions/example.txt" })).details.disabled).toBe(true);
    } else {
      await expect(tool.execute("id", { query: "q" })).rejects.toThrow(/identity/);
    }
  }
  expect(fake.calls).toEqual([]);
});

it("creates clients lazily and partitions equal-workspace clients by credentials and endpoint", () => {
  vi.stubEnv("FAKE_HONCHO_KEY", "fake-key");
  const state = createPluginState({ logger, config: {}, pluginConfig: {
    apiKey: "base", baseUrl: "http://fake.invalid", workspaceId: "shared",
    agents: { a: { apiKey: "${FAKE_HONCHO_KEY}" }, b: { apiKey: "other" }, c: { baseUrl: "http://other.invalid" } },
  } } as never);
  expect(fake.clients.size).toBe(0);
  const a = state.getAgentContext("a");
  expect(fake.clients.size).toBe(0);
  expect(a.cfg.apiKey).toBe("fake-key");
  expect(a.honcho).not.toBe(state.getAgentContext("b").honcho);
  expect(a.honcho).not.toBe(state.getAgentContext("c").honcho);
  expect(fake.calls).toEqual([]);
  expect(buildSessionKey({ sessionKey: "agent:assistant:main" })).toBe(buildSessionKey({ agentId: "assistant", sessionKey: "agent:assistant:main" }));
});

it("keeps both plugin manifest override schemas identical and free of inheritance-breaking defaults", () => {
  const schemas = ["openclaw.plugin.json", "clawdbot.plugin.json"].map((file) => JSON.parse(readFileSync(file, "utf8")).configSchema.properties.agents);
  expect(schemas[0]).toEqual(schemas[1]);
  expect(schemas[0].additionalProperties.additionalProperties).toBe(false);
  expect(Object.keys(schemas[0].additionalProperties.properties).sort()).toEqual(["workspaceId", "apiKey", "baseUrl", "timeoutMs", "noisePatterns", "disableDefaultNoisePatterns", "ownerObserveOthers", "crossSessionSearch", "agentPeerId", "toolScope"].sort());
  expect(JSON.stringify(schemas[0])).not.toContain('"default":');
});

it("persists only the active workspace's participant map", async () => {
  const state = setup();
  const main = state.getAgentContext("main"), assistant = state.getAgentContext("assistant");
  await main.getParticipantPeer("sender-a");
  await main.peersPersister.flushNow();
  await assistant.getParticipantPeer("sender-b");
  await assistant.peersPersister.flushNow();
  const a = JSON.parse(readFileSync(main.peersPersister.filePath, "utf8"));
  const b = JSON.parse(readFileSync(assistant.peersPersister.filePath, "utf8"));
  expect(Object.keys(a.peers)).toEqual(["sender-a"]);
  expect(Object.keys(b.peers)).toEqual(["sender-b"]);
});

it("routes telemetry updates without touching another agent's client", async () => {
  const state = setup();
  let hook: any;
  registerTelemetryHook({ logger, on: (_n: string, fn: any) => { hook = fn; } } as never, state);
  await hook({ model: "fake-model" }, { agentId: "assistant", sessionKey: "agent:assistant:main" });
  expect(fake.calls).toEqual(["workspace-b:telemetry"]);
  expect(fake.clients.has("workspace-a")).toBe(false);
});
