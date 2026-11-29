import { afterEach, describe, expect, it, vi } from "vitest";
import { searchObserverMessages } from "../tools/observer-message-search.js";
import { registerMessageSearchTool } from "../tools/message-search.js";

const client: any = { workspaceId: "a", http: { baseURL: "https://honcho.invalid/", apiKey: "scoped-a", defaultHeaders: { "X-Honcho-Host": "test" }, defaultQuery: { tenant: "one" } } };
const raw = (session: string, id = session) => ({ id, session_id: session, peer_id: "human", content: "synthetic", metadata: {}, created_at: "2026-01-01T00:00:00Z" });
const prepare = async () => ({ client, observerId: "agent-a" });
const run = (extra = {}) => searchObserverMessages({ prepare, query: "missing", filters: { metadata: { source: "copy" } }, limit: 10, ...extra });
function fixture(count: number, search: (body: any, signal: AbortSignal) => Promise<Response>) {
  const searchCalls: any[] = [], signals: AbortSignal[] = [];
  const transport = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://honcho.invalid");
    expect(url.pathname.startsWith("/v3/workspaces/a/")).toBe(true);
    expect(url.searchParams.get("tenant")).toBe("one");
    expect(init.headers).toMatchObject({ Authorization: "Bearer scoped-a", "X-Honcho-Host": "test" });
    const body = JSON.parse(init.body as string), signal = init.signal as AbortSignal;
    signals.push(signal);
    if (url.pathname.endsWith("/sessions")) {
      const page = Number(url.searchParams.get("page"));
      return Response.json({ pages: Math.ceil(count / 100), items: Array.from({ length: Math.min(100, Math.max(0, count - (page - 1) * 100)) }, (_, i) => ({ id: "s" + ((page - 1) * 100 + i) })) });
    }
    expect(url.pathname).toBe("/v3/workspaces/a/search");
    expect(body.filters.AND[0]).toEqual({ metadata: { source: "copy" } });
    expect(body.filters.AND[1].session_id.in.length).toBeLessThanOrEqual(100);
    searchCalls.push(body);
    return search(body, signal);
  });
  vi.stubGlobal("fetch", transport);
  return { transport, searchCalls, signals };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("server-restricted observer message search", () => {
  it("searches 74 member sessions in one server-filtered request, not 74 embeddings", async () => {
    const f = fixture(74, async () => Response.json([]));
    const result = await run();
    expect(result).toEqual({ messages: [], partial: false });
    expect(f.transport).toHaveBeenCalledTimes(2);
    expect(f.searchCalls[0].filters.AND[1].session_id.in).toHaveLength(74);
  });
  it("has bounded concurrency of four across all paginated membership batches", async () => {
    vi.useFakeTimers();let current = 0, peak = 0;
    const f = fixture(650, async () => {
      current++;peak = Math.max(peak, current);
      await new Promise(r => setTimeout(r, 10));current--;
      return Response.json([]);
    });
    const promise = run();await vi.advanceTimersByTimeAsync(100);
    expect((await promise).partial).toBe(false);
    expect(peak).toBe(4);expect(f.searchCalls).toHaveLength(7);
    expect(new Set(f.searchCalls.flatMap(b => b.filters.AND[1].session_id.in)).size).toBe(650);
  });
  it("returns gathered results on budget, aborts outstanding requests and ignores late matches", async () => {
    vi.useFakeTimers();let release: (r: Response) => void;
    const f = fixture(200, async (b) => b.filters.AND[1].session_id.in[0] === "s0"
      ? Response.json([raw("s0")]) : new Promise(resolve => { release = resolve; }));
    const promise = run({ budgetMs: 50 });await vi.advanceTimersByTimeAsync(50);
    const result = await promise;
    expect(result.partial).toBe(true);expect(result.partialReason).toBe("budget");expect(result.messages).toHaveLength(1);
    expect(f.signals.every(s => s.aborted)).toBe(true);
    release(Response.json([raw("s100")]));await vi.advanceTimersByTimeAsync(1);
    expect(result.messages).toHaveLength(1);
  });
  it.each(["initialization", "membership", "body"])("bounds a hung %s too", async (stage) => {
    vi.useFakeTimers();
    const never = () => new Promise<any>(() => {});
    const f = fixture(1, async () => ({ ok: true, json: never } as any));
    if (stage === "membership") vi.stubGlobal("fetch", vi.fn(never));
    const promise = run({ budgetMs: 20, ...(stage === "initialization" ? { prepare: never } : {}) });
    await vi.advanceTimersByTimeAsync(20);
    expect(await promise).toMatchObject({ messages: [], partial: true, partialReason: "budget" });
    if (stage === "body") expect(f.searchCalls).toHaveLength(1);
  });
  it("stops at the requested count without waiting for uncooperative in-flight calls or launching more batches", async () => {
    const f = fixture(1000, async (b) => b.filters.AND[1].session_id.in[0] === "s0"
      ? Response.json([raw("s0"), raw("s1")]) : new Promise(() => {}));
    const result = await run({ limit: 1 });
    expect(result.partial).toBe(false);expect(result.messages).toHaveLength(1);
    expect(f.searchCalls).toHaveLength(4);expect(f.signals.every(s => s.aborted)).toBe(true);
  });
  it("returns complete no-match and never searches with empty membership", async () => {
    const f = fixture(0, async () => { throw new Error("must not search"); });
    expect(await run()).toEqual({ messages: [], partial: false });expect(f.searchCalls).toHaveLength(0);
  });
  it("rejects HTTP denial without retries or an unrestricted fallback", async () => {
    const f = fixture(1, async () => new Response("secret error body", { status: 401 }));
    await expect(run()).rejects.toThrow("HTTP 401");expect(f.searchCalls).toHaveLength(1);
  });
  it("restricts the sender on the server and still checks session/sender and duplicate IDs locally", async () => {
    const f = fixture(1, async () => Response.json([raw("foreign"), { ...raw("s0", "bad"), peer_id: "other" }, raw("s0"), raw("s0")]));
    const result = await run({ prepare: async () => ({ client, observerId: "agent-a", senderId: "human" }) });
    expect(f.searchCalls[0].filters.AND[2]).toEqual({ peer_id: "human" });expect(result.messages).toHaveLength(1);
  });
  it("honors cancellation without starting work", async () => {
    const controller = new AbortController();controller.abort();const prep = vi.fn(prepare);
    expect(await run({ signal: controller.signal, prepare: prep })).toMatchObject({ partial: true, partialReason: "cancelled" });
    expect(prep).not.toHaveBeenCalled();
  });
  it("marks the zero-result tool response partial instead of claiming exhaustive absence", async () => {
    vi.useFakeTimers();let tool: any;
    const state: any = { cfg: {}, ensureInitialized: () => new Promise(() => {}), getAgentContext: () => state };
    registerMessageSearchTool({ registerTool: (factory: any) => { tool = factory({ agentId: "a" }); } } as any, state);
    const promise = tool.execute("id", { query: "q" });await vi.advanceTimersByTimeAsync(10_000);
    const result = await promise;expect(result.details).toMatchObject({ count: 0, partial: true, partialReason: "budget" });
    expect(result.content[0].text).toContain("not an exhaustive no-match");
  });
});
