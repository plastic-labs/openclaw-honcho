/**
 * Honcho session ids, named the way every Honcho plugin names them: by the
 * harness's own session id (OpenClaw's `sessionId`), on every surface — CLI,
 * TUI, Telegram, Discord and the rest.
 *
 * - `/new`, `/reset`, `/resume` and OpenClaw's daily/idle resets move the
 *   conversation to a new Honcho session. Some OpenClaw releases mint a new
 *   `sessionId` for them; others (2026.9.x) reset in place and keep it. So a
 *   reset is also counted (`before_reset`), and each later generation of the
 *   same `sessionId` is named `<sessionId>-r<n>`.
 * - Compaction keeps the Honcho session. When it rotates the physical
 *   `sessionId`, the new id is recorded as an alias of the conversation's
 *   first one (`SessionAliases`).
 * - The OpenClaw session key is not part of the name; it decides scopes and
 *   session metadata only. One exception: under `session.dmScope: "main"`,
 *   OpenClaw routes every DM, from every sender on every channel, to one
 *   session (`agent:<id>:<session.mainKey>`, one `sessionId`), and under
 *   `session.scope: "global"` every chat goes to `global`. Different people must
 *   never share a Honcho session, so on those keys the channel and sender are added.
 *
 * Sessions written by 1.7.0 and earlier (`chat-<provider>-<agent>-<hash>`) keep their
 * messages; nothing migrates them.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildSessionKey, normalizeSessionKey } from "./helpers.js";

/** Honcho rejects session ids over 100 characters. */
const MAX_LEN = 100;
const HASH_LEN = 8;

/**
 * The parts of OpenClaw's `session` config that name its shared key: DMs go to
 * `agent:<id>:<mainKey>` (`mainKey` defaults to `main`), and `scope: "global"`
 * sends every chat, DMs and groups, to `global` (`canonicalizeMainSessionAlias`).
 */
export type SessionKeyConfig = { mainKey?: string; scope?: string } | undefined;

/** OpenClaw's `normalizeMainKey`: trimmed, lowercased, `main` when empty. */
function mainKeyOf(config: SessionKeyConfig): string {
  return (typeof config?.mainKey === "string" ? config.mainKey.trim().toLowerCase() : "") || "main";
}

/** What identifies the conversation a hook or tool call belongs to. */
export type SessionNameContext = {
  /** OpenClaw's session id: `ctx.sessionId` on hooks and tools. */
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
  /** Channel of a channel-originated run: `ctx.channel` / `messageProvider` on hooks, `messageChannel` on tools. */
  channel?: string;
  /** Sender of the inbound message: `ctx.senderId` on hooks, `requesterSenderId` on tools. */
  senderId?: string;
};

function token(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Sanitize to `[A-Za-z0-9_-]` and keep under Honcho's limit, hashing the original when truncated. */
export function sessionIdSlug(original: string): string {
  const slug = original.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug.length <= MAX_LEN) return slug;
  const digest = createHash("sha256").update(original).digest("hex").slice(0, HASH_LEN);
  return `${slug.slice(0, MAX_LEN - HASH_LEN - 1).replace(/-+$/, "")}-${digest}`;
}

/** True under `session.scope: "global"`, where OpenClaw puts every chat in one `global` session. */
export function isGlobalSessionKey(sessionKey: string | undefined, config: SessionKeyConfig): boolean {
  return config?.scope === "global" && normalizeSessionKey(sessionKey).toLowerCase() === "global";
}

/**
 * True for OpenClaw's shared key, where one session holds every sender's DMs:
 * `agent:<id>:<mainKey>`, its `agent:<id>:main` alias, or `global` under global scope.
 */
export function isSharedMainKey(sessionKey?: string, config?: SessionKeyConfig): boolean {
  if (isGlobalSessionKey(sessionKey, config)) return true;
  const key = normalizeSessionKey(sessionKey).toLowerCase();
  const match = /^agent:[^:]+:(.+)$/.exec(key);
  return match !== null && (match[1] === "main" || match[1] === mainKeyOf(config));
}

/**
 * The Honcho session id for a hook or tool call. `baseOf` maps a sessionId
 * rotated by compaction back to the conversation's first one, plus its reset
 * generation (`-r<n>`). Without a
 * `sessionId` (hosts that don't report one) it falls back to 1.7.0's
 * key-derived name, so capture still works.
 */
export function honchoSessionName(
  ctx: SessionNameContext,
  baseOf: (sessionId: string) => string = (id) => id,
  resolveDefaultAgentId?: () => string,
  sessionConfig?: SessionKeyConfig,
): string {
  const sessionId = token(ctx.sessionId);
  if (!sessionId) return buildSessionKey({ sessionKey: ctx.sessionKey, agentId: ctx.agentId }, resolveDefaultAgentId);
  const root = baseOf(sessionId);
  const channel = token(ctx.channel).toLowerCase();
  const sender = token(ctx.senderId);
  const perSender = isSharedMainKey(ctx.sessionKey, sessionConfig) && channel && channel !== "unknown" && sender;
  return sessionIdSlug(perSender ? `${root}-${channel}-${sender}` : root);
}

/** Inputs from a hook's `PluginHookAgentContext`. */
export function hookSessionContext(
  ctx: {
    sessionId?: string;
    sessionKey?: string;
    agentId?: string;
    channel?: string;
    messageProvider?: string;
    senderId?: string;
  },
  senderId?: string,
): SessionNameContext {
  return {
    sessionId: ctx.sessionId,
    sessionKey: ctx.sessionKey,
    agentId: ctx.agentId,
    channel: ctx.channel ?? ctx.messageProvider,
    senderId: senderId ?? ctx.senderId,
  };
}

/** Inputs from a tool's `OpenClawPluginToolContext`. */
export function toolSessionContext(toolCtx: {
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
  messageChannel?: string;
  requesterSenderId?: string;
}): SessionNameContext {
  return {
    sessionId: toolCtx.sessionId,
    sessionKey: toolCtx.sessionKey,
    agentId: toolCtx.agentId,
    channel: toolCtx.messageChannel,
    senderId: toolCtx.requesterSenderId,
  };
}

/** Most aliases kept; the oldest go first. */
const MAX_ALIASES = 2000;

/**
 * Per conversation, what OpenClaw's sessionId alone doesn't say: which ids
 * compaction rotated (→ the conversation's first sessionId), and how many
 * times an in-place /new or /reset restarted it. Kept in a small JSON file
 * beside the peers map so a gateway restart keeps writing to the same Honcho
 * session.
 */
export class SessionAliases {
  private aliases: Record<string, string>;
  private resets: Record<string, number>;

  constructor(private readonly filePath: string) {
    const loaded = SessionAliases.load(filePath);
    this.aliases = loaded.aliases;
    this.resets = loaded.resets;
  }

  private static load(filePath: string): { aliases: Record<string, string>; resets: Record<string, number> } {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as { aliases?: unknown; resets?: unknown };
      const aliases: Record<string, string> = {};
      const resets: Record<string, number> = {};
      for (const [k, v] of Object.entries((parsed?.aliases as Record<string, unknown>) ?? {})) {
        if (typeof v === "string") aliases[k] = v;
      }
      for (const [k, v] of Object.entries((parsed?.resets as Record<string, unknown>) ?? {})) {
        if (typeof v === "number" && v > 0) resets[k] = v;
      }
      return { aliases, resets };
    } catch {
      return { aliases: {}, resets: {} };
    }
  }

  /** The conversation's base name: its first sessionId, plus `-r<n>` after n in-place resets. */
  baseOf = (sessionId: string): string => {
    const root = this.rootOf(sessionId);
    const generation = this.resets[root] ?? 0;
    return generation ? `${root}-r${generation}` : root;
  };

  /** A /new or /reset of `sessionId`: the next turn starts a new Honcho session. */
  recordReset(sessionId: string | undefined): void {
    const id = token(sessionId);
    if (!id) return;
    const root = this.rootOf(id);
    this.resets[root] = (this.resets[root] ?? 0) + 1;
    this.save();
  }

  /** The conversation's first sessionId. */
  rootOf = (sessionId: string): string => {
    let id = sessionId;
    for (let hops = 0; hops < 50 && this.aliases[id] && this.aliases[id] !== id; hops++) id = this.aliases[id];
    return id;
  };

  /** Record that compaction moved `previous` to `next`. */
  record(previous: string | undefined, next: string | undefined): void {
    const prev = token(previous);
    const nxt = token(next);
    if (!prev || !nxt || prev === nxt) return;
    const root = this.rootOf(prev);
    if (this.aliases[nxt] === root) return;
    this.aliases[nxt] = root;
    const keys = Object.keys(this.aliases);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ALIASES))) delete this.aliases[k];
    this.save();
  }

  private save(): void {
    const resetKeys = Object.keys(this.resets);
    for (const k of resetKeys.slice(0, Math.max(0, resetKeys.length - MAX_ALIASES))) delete this.resets[k];
    try {
      const dir = path.dirname(this.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, aliases: this.aliases, resets: this.resets }, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      // In memory only until the next successful write.
    }
  }
}

/** Independent of sender/channel, but stable across compaction and isolated across resets. */
export function subagentSessionName(ctx: SessionNameContext, baseOf: (sessionId: string) => string): string {
  const sessionId = token(ctx.sessionId);
  const childKey = normalizeSessionKey(ctx.sessionKey).toLowerCase();
  const identity = JSON.stringify([childKey, sessionId ? baseOf(sessionId) : null]);
  return `subagent-machine-${createHash("sha256").update(identity).digest("hex")}`;
}

/** Provenance from before_prompt_build is only valid for its exact run. */
export function provenanceKey(ctx: { sessionKey?: string; sessionId?: string; runId?: string }): string {
  return `${normalizeSessionKey(ctx.sessionKey)}\0${token(ctx.sessionId)}\0${token(ctx.runId)}`;
}
