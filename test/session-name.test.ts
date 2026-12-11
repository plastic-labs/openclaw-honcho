import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("the shared key follows OpenClaw's session config: a custom mainKey and global scope (review on #173)", () => {
    const name = (sessionKey: string, senderId: string | undefined, config?: { mainKey?: string; scope?: string }) =>
      honchoSessionName({ sessionId: SID, sessionKey, channel: senderId ? "telegram" : undefined, senderId }, (id) => id, undefined, config);

    // session.mainKey: "mykey" → the shared DM key is agent:main:mykey.
    const mainKey = { mainKey: "MyKey" };
    expect(name("agent:main:mykey", "111", mainKey)).toBe(`${SID}-telegram-111`);
    expect(name("agent:main:mykey", "222", mainKey)).toBe(`${SID}-telegram-222`);
    // Its `main` alias still counts, and a non-shared key is untouched.
    expect(name("agent:main:main", "111", mainKey)).toBe(`${SID}-telegram-111`);
    expect(name("agent:main:telegram:direct:111", "111", mainKey)).toBe(SID);

    // session.scope: "global" → every chat is `global`.
    const global = { scope: "global" };
    expect(name("global", "111", global)).toBe(`${SID}-telegram-111`);
    expect(name("global", "222", global)).toBe(`${SID}-telegram-222`);
    expect(name("global", undefined, global)).toBe(SID); // operator, no sender
    // `global` without global scope is just a key.
    expect(name("global", "111")).toBe(SID);

    // Default config: the literal `main` key still splits.
    expect(name("agent:main:main", "111")).toBe(`${SID}-telegram-111`);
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
