/**
 * An agent's own `.honcho/config.json`, in its OpenClaw workspace folder.
 *
 * It can name the agent's Honcho workspace and AI peer, and nothing else: the
 * agent can usually write to this folder, so a server, a key or the user's peer
 * is never taken from it.
 */

import { loadLocalConfig, type LocalSettings } from "@honcho-ai/harness-plugin-core";
import { HOST } from "./config.js";

export const FOLDER_FIELDS = ["workspace", "aiPeer"] as const satisfies readonly (keyof LocalSettings)[];

/** What Honcho accepts as a workspace or peer id. */
const ID = /^[A-Za-z0-9_-]{1,512}$/;

export type AgentFolder = {
  path: string;
  workspace?: string;
  aiPeer?: string;
  /** Settings in the file that are not taken from a folder. */
  ignored: string[];
  /** Why the file can't be used. The agent's memory is paused until it is fixed. */
  problem?: string;
};

/**
 * Per process, not per plugin state: OpenClaw registers the plugin more than
 * once, and hooks and tools must agree. A file changed later, by the agent or
 * anyone else, applies at the next gateway start.
 */
const seen = new Map<string, AgentFolder | null>();
const reported = new Set<string>();

/** True once per agent and process, for logging what its folder config does. */
export function firstReport(agentId: string): boolean {
  if (reported.has(agentId)) return false;
  reported.add(agentId);
  return true;
}

/** Tests only: read the files again. */
export function resetAgentFoldersForTest(): void {
  seen.clear();
  reported.clear();
}

/** The config that applies to `dir`, or null. `peerName` is the user's peer, which no agent may write as. */
export function agentFolder(dir: string, peerName: string): AgentFolder | null {
  const cached = seen.get(dir);
  if (cached !== undefined) return cached;
  const folder = readAgentFolder(dir, peerName);
  seen.set(dir, folder);
  return folder;
}

function readAgentFolder(dir: string, peerName: string): AgentFolder | null {
  const local = loadLocalConfig(dir, { host: HOST, fields: FOLDER_FIELDS });
  if (!local) return null;
  const { path, ignored } = local;
  const { workspace, aiPeer } = local.settings;
  if (local.invalid) return { path, ignored, problem: local.invalid };
  for (const [key, value] of Object.entries({ workspace, aiPeer })) {
    if (value !== undefined && !ID.test(value)) {
      return { path, ignored, problem: `${path} has ${key} "${value}"; use letters, digits, "-" and "_" only.` };
    }
  }
  if (aiPeer === peerName) {
    return { path, ignored, problem: `${path} has aiPeer "${aiPeer}", which is the user's own peer.` };
  }
  return { path, workspace, aiPeer, ignored };
}

/** Thrown by `state.forAgent` when the agent's folder config can't be used. Logged once, where it is found. */
export class MemoryPausedError extends Error {
  constructor(agentId: string, problem: string) {
    super(`Honcho memory is paused for agent "${agentId}": ${problem} Fix the file and restart the gateway.`);
    this.name = "MemoryPausedError";
  }
}
