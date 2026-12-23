import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { HonchoError } from "@honcho-ai/sdk";
import { sharedConfigPath } from "./config.js";

/** Honcho's own words, with the link to fix it, when it refused a request for lack of credits (402). */
export function outOfCredits(error: unknown): string | undefined {
  if (!(error instanceof HonchoError) || error.status !== 402) return undefined;
  return error.message.replace(/^Payment required:\s*/, "") || "The Honcho account is out of credits.";
}

const pauseFile = () => path.join(path.dirname(sharedConfigPath()), "openclaw-honcho.paused");

/** Why Honcho refused the last save; undefined when it was accepted. */
export function pauseReason(): string | undefined {
  try {
    return readFileSync(pauseFile(), "utf-8") || undefined;
  } catch {
    return undefined;
  }
}

/** Record why Honcho refused a save, or (no `reason`) that it accepted one. A file, so `openclaw honcho status` sees it. */
export function setPaused(reason?: string): void {
  if (reason === pauseReason()) return;
  try {
    if (reason) {
      mkdirSync(path.dirname(pauseFile()), { recursive: true });
      writeFileSync(pauseFile(), reason);
    } else rmSync(pauseFile(), { force: true });
  } catch {
    // A notice that can't be written must not fail the save.
  }
}

/** Chats that were open during a pause. */
const pausedChats = new Set<string>();

/**
 * What the agent should tell the person in this chat. It stays in the prompt for the whole pause, and
 * after it: when the note left after one turn, the agent took back what it had said.
 */
export function pauseNote(chat: string): string {
  const reason = pauseReason();
  if (reason) {
    pausedChats.add(chat);
    return `## Honcho memory is paused\n\nHoncho refused to save the last messages: ${reason} Until that is fixed, nothing said here is remembered and honcho_ask fails. Tell the person so in one short line, with the link, unless you already have in this chat, and that saving starts again by itself once credits are added.`;
  }
  if (!pausedChats.has(chat)) return "";
  return "## Honcho memory is back\n\nHoncho had stopped saving this chat because the account was out of credits. It is saving again, but the messages from while it was paused were not saved. Tell the person so in one short line, unless you already have in this chat.";
}
