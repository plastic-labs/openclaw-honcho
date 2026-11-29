import { describe, expect, it, vi } from "vitest";
import { registerContextTool } from "../tools/context.js";
import { registerSearchTool } from "../tools/search.js";
import { registerMessageSearchTool } from "../tools/message-search.js";
import { honchoConfigSchema, resolveForAgent } from "../config.js";

function fixture(toolScope?: "observer" | "workspace") {
  const owner = {
    id: "human", card: vi.fn(async () => ["global-a", "private-b"]),
    representation: vi.fn(async () => "global-a private-b"), search: vi.fn(async () => [message("b", "human")]),
  };
  function message(sessionId: string, peerId: string) { return { id: sessionId + peerId, sessionId, peerId, content: sessionId === "b" ? "private-b" : "visible-a" }; }
  const own = { id: "a", search: vi.fn(async () => [message("a", "human"), message("a", "agent-a"), message("b", "human")]) };
  const foreign = { id: "b", search: vi.fn(async () => [message("b", "human")]) };
  const agent = {
    id: "agent-a", card: vi.fn(async (target: unknown) => target === owner ? ["visible-a"] : ["private-b"]),
    representation: vi.fn(async (opts: any) => opts.target === owner ? "1. visible-a" : "private-b"),
    sessions: vi.fn(async () => ({ async *[Symbol.asyncIterator]() { yield own; } })),
    search: vi.fn(async () => [message("b", "agent-b")]),
  };
  const state: any = {
    cfg: { toolScope }, getAgentContext: () => state, ensureInitialized: vi.fn(async () => {}),
    getAgentPeer: vi.fn(async () => agent), resolveToolParticipantPeer: vi.fn(async () => owner),
    honcho: { search: vi.fn(async () => [message("a", "human"), message("b", "human")]) },
    isParticipantPeerId: (id: string) => id === "human",
  };
  function tool(register: any) {
    let result: any;
    register({ registerTool: (factory: any) => { result = factory({ agentId: "a", sessionKey: "agent:a:main" }); } }, state);
    return result;
  }
  return { state, owner, agent, own, foreign, tool };
}

describe("shared-workspace tools are observer-scoped by default", () => {
  it.each(["card", "full"])("context %s returns A's view of the human, never the human's global view", async (detail) => {
    const { tool, agent, owner } = fixture();
    const result = await tool(registerContextTool).execute("id", { detail });
    expect(JSON.stringify(result)).toContain("visible-a");
    expect(JSON.stringify(result)).not.toContain("private-b");
    expect(owner.card).not.toHaveBeenCalled(); expect(owner.representation).not.toHaveBeenCalled();
    if (detail === "card") expect(agent.card).toHaveBeenCalledWith(owner);
    else expect(agent.representation).toHaveBeenCalledWith(expect.objectContaining({ target: owner }));
  });
  it("conclusion search uses A as observer and the requester as target", async () => {
    const { tool, agent, owner } = fixture();
    const result = await tool(registerSearchTool).execute("id", { query: "private-b" });
    expect(result.details.representation).not.toContain("private-b");
    expect(result.details.representation).toBe("1. visible-a");
    expect(agent.representation).toHaveBeenCalledWith(expect.objectContaining({ target: owner, searchQuery: "private-b" }));
    expect(owner.representation).not.toHaveBeenCalled();
  });
  it.each(["all", "user", "agent"])("message search from=%s never searches B's sessions or returns B's messages", async (from) => {
    const { tool, state, own, foreign, owner, agent } = fixture();
    const result = await tool(registerMessageSearchTool).execute("id", { query: "q", from, metadata: { session_id: "b" } });
    expect(result.details.results.length).toBe(from === "all" ? 2 : 1);
    expect(result.details.results.every((m: any) => m.session_id === "a")).toBe(true);
    expect(own.search).toHaveBeenCalled(); expect(foreign.search).not.toHaveBeenCalled();
    expect(state.honcho.search).not.toHaveBeenCalled(); expect(owner.search).not.toHaveBeenCalled(); expect(agent.search).not.toHaveBeenCalled();
  });
  it("an empty membership is empty, not a workspace fallback", async () => {
    const { tool, agent, state } = fixture(); agent.sessions.mockResolvedValue({ async *[Symbol.asyncIterator]() {} });
    expect((await tool(registerMessageSearchTool).execute("id", { query: "q" })).details.count).toBe(0);
    expect(state.honcho.search).not.toHaveBeenCalled();
  });
  it("an observer lookup error fails closed", async () => {
    const { tool, agent, owner } = fixture(); agent.representation.mockRejectedValue(new Error("unavailable"));
    await expect(tool(registerSearchTool).execute("id", { query: "q" })).rejects.toThrow("unavailable");
    expect(owner.representation).not.toHaveBeenCalled();
  });
  it("workspace behaviour requires explicit opt-in and preserves all three legacy paths", async () => {
    const { tool, owner, state, agent } = fixture("workspace");
    expect((await tool(registerContextTool).execute("id", {})).details.facts).toContain("private-b");
    expect((await tool(registerSearchTool).execute("id", { query: "q" })).details.representation).toContain("private-b");
    expect((await tool(registerMessageSearchTool).execute("id", { query: "q" })).details.count).toBe(2);
    expect(owner.card).toHaveBeenCalled(); expect(state.honcho.search).toHaveBeenCalled(); expect(agent.sessions).not.toHaveBeenCalled();
  });
  it("strict deployment mapping rejects an absent or inherited workspace", () => {
    const cfg = honchoConfigSchema.parse({ apiKey: "fake", requireAgentMapping: true, agents: { a: {}, b: { workspaceId: "b" } } });
    expect(() => resolveForAgent(cfg, "a")).toThrow(/explicit/);
    expect(() => resolveForAgent(cfg, "missing")).toThrow(/explicit/);
    expect(resolveForAgent(cfg, "b").workspaceId).toBe("b");
    expect(cfg.toolScope).toBe("observer");
  });
});
