import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMessages } from "../hooks/capture.js";
import { registerSessionHooks } from "../hooks/session.js";
import { buildSessionKey } from "../helpers.js";
import {
  SessionAliases,
  honchoSessionName,
  hookSessionContext,
  sessionIdSlug,
  toolSessionContext,
} from "../session-name.js";
import type { PluginState } from "../state.js";

const SID = "3f2b8c1e-5a7d-4e2f-9b10-6c4d2a1e0f99";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "openclaw-honcho-sessions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Honcho session names follow OpenClaw's sessionId", () => {
  it("names a session by its sessionId on every surface, without the session key", () => {
    for (const sessionKey of [
      "agent:main:main", // TUI / CLI operator, Control UI
      "agent:main:telegram:direct:111",
      "agent:main:discord:channel:987",
      "agent:main:telegram:group:-100123",
    ]) {
      expect(honchoSessionName({ sessionId: SID, sessionKey, agentId: "main" })).toBe(SID);
    }
  });

  it("two senders DMing under dmScope main never share a session", () => {
    // OpenClaw routes both DMs to agent:main:main with one sessionId.
    const alice = honchoSessionName({ sessionId: SID, sessionKey: "agent:main:main", channel: "telegram", senderId: "111" });
    const bob = honchoSessionName({ sessionId: SID, sessionKey: "agent:main:main", channel: "telegram", senderId: "222" });
    const operator = honchoSessionName({ sessionId: SID, sessionKey: "agent:main:main" });
    expect(alice).toBe(`${SID}-telegram-111`);
    expect(bob).toBe(`${SID}-telegram-222`);
    expect(new Set([alice, bob, operator]).size).toBe(3);
    // Per-sender keys (any non-main dmScope) are already one chat each.
    expect(honchoSessionName({ sessionId: SID, sessionKey: "agent:main:telegram:direct:111", channel: "telegram", senderId: "111" })).toBe(SID);
  });

  it("/new and /reset rotate the sessionId, so the conversation moves to a new session", () => {
    const before = honchoSessionName({ sessionId: SID, sessionKey: "agent:main:telegram:direct:111" });
    const after = honchoSessionName({ sessionId: "a1b2c3d4-0000-4000-8000-000000000001", sessionKey: "agent:main:telegram:direct:111" });
    expect(after).not.toBe(before);
  });

  it("hooks and tools resolve the same session for the same conversation", () => {
    const hook = hookSessionContext({ sessionId: SID, sessionKey: "agent:main:main", channel: "telegram", senderId: "111" });
    const tool = toolSessionContext({ sessionId: SID, sessionKey: "agent:main:main", messageChannel: "telegram", requesterSenderId: "111" });
    expect(honchoSessionName(hook)).toBe(honchoSessionName(tool));
  });

  it("falls back to 1.7.0's key-derived name when the host reports no sessionId", () => {
    const ctx = { sessionKey: "agent:main:telegram:direct:111", agentId: "main" };
    expect(honchoSessionName(ctx)).toBe(buildSessionKey(ctx));
  });

  it("stays within Honcho's 100-character limit, keeping long ids distinct", () => {
    const a = sessionIdSlug(`${"x".repeat(120)}-a`);
    const b = sessionIdSlug(`${"x".repeat(120)}-b`);
    expect(a.length).toBeLessThanOrEqual(100);
    expect(a).not.toBe(b);
    expect(sessionIdSlug("abc/def:ghi")).toBe("abc-def-ghi");
  });
});

describe("compaction keeps the Honcho session", () => {
  function hooks(aliases: SessionAliases) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
    registerSessionHooks({ on: (name: string, fn: never) => { handlers[name] = fn; } } as never, { sessionAliases: aliases } as PluginState);
    return handlers;
  }

  it("a sessionId rotated by compaction keeps naming the conversation's first session, across restarts", () => {
    const file = join(dir, "aliases.json");
    const aliases = new SessionAliases(file);
    const h = hooks(aliases);
    const name = (sessionId: string) => honchoSessionName({ sessionId, sessionKey: "agent:main:main" }, aliases.rootOf);

    h.after_compaction({ previousSessionId: SID }, { sessionId: "gen-2" });
    h.session_end({ sessionId: "gen-2", nextSessionId: "gen-3", reason: "compaction" }, {});
    expect(name("gen-2")).toBe(SID);
    expect(name("gen-3")).toBe(SID);

    // A gateway restart reads the aliases back.
    expect(honchoSessionName({ sessionId: "gen-3" }, new SessionAliases(file).rootOf)).toBe(SID);
    expect(JSON.parse(readFileSync(file, "utf-8")).aliases).toEqual({ "gen-2": SID, "gen-3": SID });
  });

  it("a /new or /reset session_end records nothing: those start a new session", () => {
    const aliases = new SessionAliases(join(dir, "aliases.json"));
    const h = hooks(aliases);
    for (const reason of ["new", "reset", "idle", "daily"]) {
      h.session_end({ sessionId: SID, nextSessionId: `next-${reason}`, reason }, {});
      expect(aliases.rootOf(`next-${reason}`)).toBe(`next-${reason}`);
    }
  });
});

describe("/new and /reset start a new Honcho session", () => {
  function hooks(aliases: SessionAliases) {
    const handlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
    registerSessionHooks({ on: (name: string, fn: never) => { handlers[name] = fn; } } as never, { sessionAliases: aliases } as PluginState);
    return handlers;
  }

  it("an in-place reset (OpenClaw 2026.9.x keeps the sessionId) moves to <sessionId>-r<n>, across restarts", () => {
    const file = join(dir, "aliases.json");
    const aliases = new SessionAliases(file);
    const h = hooks(aliases);
    const name = (a: SessionAliases) =>
      honchoSessionName({ sessionId: SID, sessionKey: "agent:main:main", channel: "telegram", senderId: "111" }, a.baseOf);

    expect(name(aliases)).toBe(`${SID}-telegram-111`);
    h.before_reset({ reason: "new" }, { sessionId: SID, sessionKey: "agent:main:main" });
    expect(name(aliases)).toBe(`${SID}-r1-telegram-111`);
    h.before_reset({ reason: "reset" }, { sessionId: SID });
    expect(name(aliases)).toBe(`${SID}-r2-telegram-111`);
    expect(name(new SessionAliases(file))).toBe(`${SID}-r2-telegram-111`);

    // Compaction after a reset keeps the reset's session.
    h.after_compaction({ previousSessionId: SID }, { sessionId: "gen-2" });
    expect(honchoSessionName({ sessionId: "gen-2" }, aliases.baseOf)).toBe(`${SID}-r2`);
  });
});

describe("capture writes each conversation to its own session", () => {
  function state() {
    const sessions = new Map<string, { messages: string[]; metadata: Record<string, unknown> }>();
    const peer = (id: string) => ({ id, message: (content: string) => ({ peerId: id, content }) });
    const s = {
      cfg: { noisePatterns: [], peerName: "owner", workspaceId: "w", baseUrl: "https://api.honcho.dev" },
      turnProvenance: new Map(),
      sessionAliases: new SessionAliases(join(dir, "aliases.json")),
      honcho: {
        session: vi.fn(async (id: string) => {
          if (!sessions.has(id)) sessions.set(id, { messages: [], metadata: {} });
          const rec = sessions.get(id)!;
          return {
            getMetadata: async () => rec.metadata,
            setMetadata: async (m: Record<string, unknown>) => {
              rec.metadata = m;
            },
            addPeers: async () => undefined,
            addMessages: async (batch: Array<{ content: string }>) => {
              rec.messages.push(...batch.map((m) => m.content));
            },
          };
        }),
      },
      ensureInitialized: async () => undefined,
      getAgentPeer: async () => peer("agent-main"),
      getParticipantPeer: async (sender?: string) => peer(sender ?? "owner"),
      resolveDefaultAgentId: () => "main",
    } as unknown as PluginState;
    s.sessionName = (c) => honchoSessionName(c, s.sessionAliases.baseOf);
    return { s, sessions };
  }
  const api = { logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never;
  const turn = (text: string) => [{ role: "user", content: text, timestamp: 1 }];

  it("dmScope main: Alice and Bob land in different sessions; /new moves Alice; compaction keeps her", async () => {
    const { s, sessions } = state();
    const main = { sessionKey: "agent:main:main", agentId: "main", channel: "telegram", messageProvider: "telegram" };

    await flushMessages(api, s, turn("alice one"), { ...main, sessionId: SID, senderId: "111" });
    await flushMessages(api, s, turn("bob one"), { ...main, sessionId: SID, senderId: "222" });
    expect(sessions.get(`${SID}-telegram-111`)?.messages).toEqual(["alice one"]);
    expect(sessions.get(`${SID}-telegram-222`)?.messages).toEqual(["bob one"]);
    expect(sessions.get(`${SID}-telegram-111`)?.metadata).toMatchObject({
      openclawSessionKey: "agent:main:main",
      openclawSessionId: SID,
      participantSenderId: "111",
    });

    // Compaction rotates the physical id; the conversation stays put.
    s.sessionAliases.record(SID, "compacted-gen-2");
    await flushMessages(api, s, turn("alice after compaction"), { ...main, sessionId: "compacted-gen-2", senderId: "111" });
    expect(sessions.get(`${SID}-telegram-111`)?.messages).toEqual(["alice one", "alice after compaction"]);

    // /new in place (OpenClaw 2026.9.x: same sessionId, before_reset fires): a new Honcho session.
    s.sessionAliases.recordReset("compacted-gen-2");
    await flushMessages(api, s, turn("alice after /new"), { ...main, sessionId: "compacted-gen-2", senderId: "111" });
    expect(sessions.get(`${SID}-r1-telegram-111`)?.messages).toEqual(["alice after /new"]);
    expect(sessions.get(`${SID}-telegram-111`)?.messages).toHaveLength(2);
    // Under dmScope main the reset is OpenClaw's whole shared session, so Bob moves too.
    await flushMessages(api, s, turn("bob after /new"), { ...main, sessionId: SID, senderId: "222" });
    expect(sessions.get(`${SID}-r1-telegram-222`)?.messages).toEqual(["bob after /new"]);

    // /new on releases that mint a new sessionId: also a new Honcho session.
    const NEW = "9d8c7b6a-1111-4222-8333-444455556666";
    await flushMessages(api, s, turn("alice after a rotating /new"), { ...main, sessionId: NEW, senderId: "111" });
    expect(sessions.get(`${NEW}-telegram-111`)?.messages).toEqual(["alice after a rotating /new"]);
  });

  it("the TUI operator on the main key gets the plain sessionId, apart from channel DMs", async () => {
    const { s, sessions } = state();
    await flushMessages(api, s, turn("from the TUI"), { sessionKey: "agent:main:main", agentId: "main", sessionId: SID });
    expect(sessions.get(SID)?.messages).toEqual(["from the TUI"]);
  });
});
