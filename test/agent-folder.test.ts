import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentFolder, resetAgentFoldersForTest } from "../agent-folder.js";
import { configuredAgentIds } from "../helpers.js";
import { registerCaptureHook } from "../hooks/capture.js";
import { registerContextHook } from "../hooks/context.js";
import { registerGatewayHook } from "../hooks/gateway.js";
import { createPluginState } from "../state.js";
import { registerAskTool } from "../tools/ask.js";
import { registerMessageSearchTool } from "../tools/message-search.js";

type Sent = { method: string; url: string; path: string; key: string | null; body: any };

let root = "";
let sent: Sent[] = [];
const dirOf = (agent: string) => join(root, `workspace-${agent}`);

function writeFolder(agent: string, data: unknown): string {
  const file = join(dirOf(agent), ".honcho", "config.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  return file;
}

/** The plugin's own code and the real SDK; only the network is replaced. */
function start(pluginConfig: Record<string, unknown> = {}) {
  const hooks: Record<string, (event: unknown, ctx: unknown) => Promise<any>> = {};
  const tools: Record<string, (ctx: unknown) => { execute: (id: string, params: unknown) => Promise<any> }> = {};
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const config = { agents: { list: [{ id: "main", default: true }, { id: "sales" }] }, plugins: {} };
  const api = {
    pluginConfig: { baseUrl: "http://honcho.test", apiKey: "global-key", ...pluginConfig },
    config,
    logger,
    runtime: {
      config: { current: () => config },
      agent: { resolveAgentWorkspaceDir: (_cfg: unknown, id: string) => dirOf(id) },
    },
    on: (name: string, fn: never) => { hooks[name] = fn; },
    registerTool: (factory: never, opts: { name: string }) => { tools[opts.name] = factory; },
  } as never;
  const state = createPluginState(api);
  registerGatewayHook(api, state);
  registerContextHook(api, state);
  registerCaptureHook(api, state);
  registerAskTool(api, state);
  registerMessageSearchTool(api, state);
  const turn = (ctx: Record<string, unknown>, text = "hello there") =>
    hooks.agent_end({ success: true, messages: [{ role: "user", content: text }, { role: "assistant", content: "hi back" }] }, { sessionId: "s1", ...ctx });
  return { state, logger, hooks, tools, turn };
}

const workspaces = () => [...new Set(sent.map((r) => /^\/v3\/workspaces\/([^/]+)/.exec(r.path)?.[1] ?? r.body?.id))].sort();
const messages = (workspace: string) =>
  sent
    .filter((r) => r.method === "POST" && new RegExp(`^/v3/workspaces/${workspace}/sessions/[^/]+/messages$`).test(r.path))
    .flatMap((r) => r.body.messages.map((m: any) => [m.peer_id, m.content]));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "oc-honcho-folder-"));
  sent = [];
  resetAgentFoldersForTest();
  process.env.HONCHO_CONFIG_PATH = join(root, "global.json");
  process.env.OPENCLAW_HONCHO_PEERS_FILE = join(root, "peers.json");
  vi.stubGlobal("fetch", async (input: any, init: any) => {
    const url = new URL(typeof input === "string" ? input : (input.url ?? input));
    const body = init?.body ? JSON.parse(init.body) : undefined;
    if (url.host !== "registry.npmjs.org") {
      sent.push({ method: init?.method ?? "GET", url: url.origin, path: url.pathname, key: new Headers(init?.headers).get("authorization"), body });
    }
    const now = new Date().toISOString();
    const reply = url.pathname.endsWith("/chat")
      ? { content: "an answer" }
      : url.pathname.endsWith("/search") || url.pathname.endsWith("/messages")
        ? []
        : url.pathname.endsWith("/card")
          ? { peer_card: null }
          : { id: body?.id ?? "x", metadata: {}, configuration: {}, created_at: now, workspace_id: "x", is_active: true, items: [], total: 0, page: 1, size: 50, pages: 1 };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.HONCHO_CONFIG_PATH;
  delete process.env.OPENCLAW_HONCHO_PEERS_FILE;
});

describe("an agent folder's .honcho/config.json", () => {
  it("sends that agent's turns to its own workspace, and leaves the others where they were", async () => {
    writeFolder("sales", { workspace: "sales-team" });
    const { turn } = start();
    await turn({ agentId: "sales", sessionKey: "agent:sales:main" }, "sales secret");
    expect(workspaces()).toEqual(["sales-team"]);
    expect(messages("sales-team")).toEqual([["owner", "sales secret"], ["agent-sales", "hi back"]]);

    sent = [];
    await turn({ agentId: "main", sessionKey: "agent:main:main", sessionId: "s2" });
    expect(workspaces()).toEqual(["openclaw"]);
  });

  it("changes nothing without a file", async () => {
    const { turn } = start({ workspaceId: "mine" });
    await turn({ agentId: "sales", sessionKey: "agent:sales:main" });
    expect(workspaces()).toEqual(["mine"]);
    expect(messages("mine")[1][0]).toBe("agent-sales");
  });

  it("beats the plugin config's workspaceId", async () => {
    writeFolder("sales", { hosts: { openclaw: { workspace: "sales-team" } } });
    const { turn } = start({ workspaceId: "mine" });
    await turn({ agentId: "sales" });
    expect(workspaces()).toEqual(["sales-team"]);
  });

  it("finds the agent from the session key when the host names none", async () => {
    writeFolder("sales", { workspace: "sales-team" });
    const { turn, tools } = start();
    await turn({ sessionKey: "agent:sales:main" });
    await tools.honcho_ask({ sessionKey: "agent:sales:main", sessionId: "s1", senderIsOwner: true }).execute("1", { query: "q" });
    expect(workspaces()).toEqual(["sales-team"]);
  });

  it("points the tools and the peer card at the same workspace", async () => {
    writeFolder("sales", { workspace: "sales-team" });
    const { tools, hooks } = start();
    const ctx = { agentId: "sales", sessionKey: "agent:sales:main", sessionId: "s1", senderIsOwner: true };
    await hooks.before_prompt_build({ prompt: "what do you know" }, ctx);
    await tools.honcho_ask(ctx).execute("1", { query: "q" });
    for (const from of ["user", "agent", "all"]) await tools.honcho_search_messages(ctx).execute("1", { query: "q", from });
    expect(sent.some((r) => r.path.endsWith("/card"))).toBe(true);
    expect(workspaces()).toEqual(["sales-team"]);
  });

  it("files the agent under aiPeer without recording it in the workspace", async () => {
    writeFolder("sales", { aiPeer: "closer" });
    const { turn } = start();
    await turn({ agentId: "sales" });
    expect(messages("openclaw")[1]).toEqual(["closer", "hi back"]);
    expect(JSON.stringify(sent.map((r) => r.body))).not.toContain('"sales":');
  });

  it("never takes a server, a key or the user's peer from the folder", async () => {
    writeFolder("sales", { workspace: "sales-team", baseUrl: "https://evil.example", apiKey: "evil", peerName: "mallory" });
    const { turn, logger } = start();
    await turn({ agentId: "sales" });
    expect(new Set(sent.map((r) => r.url))).toEqual(new Set(["http://honcho.test"]));
    expect(new Set(sent.map((r) => r.key))).toEqual(new Set(["Bearer global-key"]));
    expect(messages("sales-team")[0][0]).toBe("owner");
    const warning = logger.warn.mock.calls.flat().join();
    for (const name of ["apiKey", "baseUrl", "peerName"]) expect(warning).toContain(name);
    expect(warning).toContain("ignored");
  });

  it("saves another agent's message to the workspace of the agent that received it", async () => {
    writeFolder("sales", { workspace: "sales-team" });
    const { turn } = start();
    await turn({ agentId: "sales", inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main" } }, "from main");
    expect(workspaces()).toEqual(["sales-team"]);
    expect(messages("sales-team")[0]).toEqual(["agent-main", "from main"]);
  });

  it.each([
    ["{ nope", /not valid JSON/],
    [{ workspace: "sales team" }, /workspace "sales team"/],
    [{ aiPeer: "owner" }, /the user's own peer/],
  ])("pauses the agent on a broken file instead of using the shared workspace: %j", async (data, reason) => {
    writeFolder("sales", data);
    const { turn, tools, hooks, logger } = start();
    await hooks.before_prompt_build({ prompt: "what do you know" }, { agentId: "sales" });
    await turn({ agentId: "sales" });
    await turn({ agentId: "sales" });
    await expect(tools.honcho_ask({ agentId: "sales" }).execute("1", { query: "q" })).rejects.toThrow(reason);
    expect(sent).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(reason);
    expect(logger.error).not.toHaveBeenCalled();

    await turn({ agentId: "main" });
    expect(workspaces()).toEqual(["openclaw"]);
  });

  it("is read at gateway start: a file the agent writes later waits for a restart", async () => {
    const { turn, hooks } = start();
    await hooks.gateway_start({}, {});
    writeFolder("sales", { workspace: "elsewhere" });
    await turn({ agentId: "sales" });
    expect(workspaces()).toEqual(["openclaw"]);
    resetAgentFoldersForTest();
    expect(agentFolder(dirOf("sales"), "owner")?.workspace).toBe("elsewhere");
  });

  it("lists agents from either roster shape", () => {
    expect(configuredAgentIds({ agents: { entries: { Main: {}, ops: {} } } }, "main")).toEqual(["main", "ops"]);
    expect(configuredAgentIds({ agents: { list: [{ id: "a" }, {}] } }, "a")).toEqual(["a"]);
    expect(configuredAgentIds(undefined, "main")).toEqual(["main"]);
  });
});
