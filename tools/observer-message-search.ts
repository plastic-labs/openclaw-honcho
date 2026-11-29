import { Message, type Honcho, type MessageResponse } from "@honcho-ai/sdk";

export const MESSAGE_SEARCH_BUDGET_MS = 10_000;
export const MESSAGE_SEARCH_CONCURRENCY = 4;
const SESSION_BATCH_SIZE = 100;

/** One deadline covers initialization, membership pagination and bounded search batches. */
export async function searchObserverMessages(options: {
  prepare: () => Promise<{ client: Honcho; observerId: string; senderId?: string }>;
  query: string;
  filters: Record<string, unknown>;
  limit: number;
  signal?: AbortSignal;
  budgetMs?: number;
}) {
  const controller = new AbortController();
  const messages: Message[] = [];
  const seen = new Set<string>();
  let stopReason: "budget" | "cancelled" | undefined;
  let resolveStop: () => void;
  const stopped = new Promise<void>((resolve) => { resolveStop = resolve; });
  const stop = (reason: "budget" | "cancelled") => {
    stopReason = reason;
    controller.abort();
    resolveStop();
  };
  const cancel = () => stop("cancelled");
  const timer = setTimeout(() => stop("budget"), options.budgetMs ?? MESSAGE_SEARCH_BUDGET_MS);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const active = () => !controller.signal.aborted && messages.length < options.limit;

  const work = async () => {
    if (!active()) return;
    const { client, observerId, senderId } = await options.prepare();
    if (!active()) return;
    // SDK 2.5 exposes its HTTP configuration publicly, but search()/sessions()
    // don't accept AbortSignal. Use the documented endpoints with the same
    // destination credentials/telemetry and no retry past this call's deadline.
    const http = client.http;
    async function post<T>(route: string, body: unknown, query: Record<string, string | number> = {}): Promise<T> {
      controller.signal.throwIfAborted();
      const url = new URL(http.baseURL.replace(/\/$/, "") + "/v3/workspaces/" + encodeURIComponent(client.workspaceId) + route);
      for (const [key, value] of Object.entries(http.defaultQuery ?? {})) {
        if (Array.isArray(value)) for (const entry of value) url.searchParams.append(key, String(entry));
        else if (value !== undefined) url.searchParams.set(key, String(value));
      }
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
      const response = await fetch(url, {
        method: "POST",
        headers: { ...http.defaultHeaders, "Content-Type": "application/json", ...(http.apiKey ? { Authorization: `Bearer ${http.apiKey}` } : {}) },
        body: JSON.stringify(body), signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Honcho observer search failed (HTTP ${response.status})`);
      return response.json() as Promise<T>;
    }
    const sessionIds = new Set<string>();
    for (let page = 1; active(); page++) {
      const membership = await post<{ items: { id: string }[]; pages: number }>(
        `/peers/${encodeURIComponent(observerId)}/sessions`, {}, { page, size: 100, reverse: "true" },
      );
      for (const session of membership.items) sessionIds.add(session.id);
      if (page >= membership.pages) break;
    }
    if (!active() || sessionIds.size === 0) return;
    const ids = [...sessionIds];
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += SESSION_BATCH_SIZE) batches.push(ids.slice(i, i + SESSION_BATCH_SIZE));
    let next = 0;
    async function worker() {
      while (active() && next < batches.length) {
        const batch = batches[next++];
        const allowed = new Set(batch);
        // This allowlist restricts the server query itself. Metadata cannot
        // replace it, and a sender filter alone is not an observer boundary.
        const matches = await post<MessageResponse[]>("/search", {
          query: options.query, limit: options.limit,
          filters: { AND: [options.filters, { session_id: { in: batch } }, ...(senderId ? [{ peer_id: senderId }] : [])] },
        });
        if (!active()) return;
        for (const raw of matches) {
          if (!allowed.has(raw.session_id) || (senderId && raw.peer_id !== senderId)) continue;
          const key = JSON.stringify([raw.session_id, raw.id]);
          if (seen.has(key)) continue;
          seen.add(key);
          messages.push(Message.fromApiResponse(raw));
          if (messages.length >= options.limit) {
            controller.abort();
            resolveStop();
            return;
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(MESSAGE_SEARCH_CONCURRENCY, batches.length) }, worker));
  };
  try {
    // The race also bounds SDK initialization and transports that ignore abort.
    // Late completion cannot append results after the signal has been aborted.
    await Promise.race([work().catch((error) => {
      if (!controller.signal.aborted) throw error;
    }), stopped]);
    return { messages: [...messages], partial: !!stopReason, ...(stopReason ? { partialReason: stopReason } : {}) };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    controller.abort();
  }
}
