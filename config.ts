/**
 * Configuration schema and parsing for the Honcho memory plugin.
 */

import { readFileSync } from "node:fs";
import { configPath, loadConfig } from "@honcho-ai/harness-plugin-core";

export const DEFAULT_NOISE_PATTERNS: string[] = [
  "HEARTBEAT_OK",
  "A scheduled reminder has been triggered",
  "Execute your Session Startup sequence now",
  "Queued messages from",
];

/**
 * How far a recall call may reach.
 *
 * - `session`   — this Honcho session only.
 * - `scope`     — the sessions in `recall.scopeName`, a Honcho scope. Needs a
 *                 workspace-level API key. A scope with no member sessions
 *                 returns nothing rather than widening. Not to be confused with
 *                 a missing or blank `scopeName`, which falls back to `session`
 *                 below.
 * - `workspace` — every session the peer has written to.
 */
export const RECALL_SCOPES = ["session", "scope", "workspace"] as const;
export type RecallScope = (typeof RECALL_SCOPES)[number];

/**
 * Recall boundaries, set per path.
 *
 * Automatic and ask recall default to `workspace`, which is Honcho's design: a workspace is
 * the memory universe, and a peer's representation is synthesized across its
 * sessions. Narrowing is opt-in, for operators who want recall focused on the
 * conversation at hand rather than everything the peer has ever said.
 *
 * Narrowing is not a tenancy boundary. Keeping separate tenants apart belongs
 * at the workspace level, or in a scope — not in how far a single recall call
 * reaches inside a shared workspace.
 *
 * Automatic/ask recall boundaries below are distinct from toolScope, which
 * defaults explicit tools to the calling agent observer. Workspace-global tool
 * behaviour requires an explicit toolScope: "workspace" opt-in.
 */
export type RecallConfig = {
  automatic: RecallScope;
  ask: RecallScope;
  scopeName?: string;
};

export type HonchoConfig = {
  agents?: Record<string, AgentConfigOverrides>;
  agentPeerId?: string;
  requireAgentMapping?: boolean;
  toolScope?: "observer" | "workspace";
  apiKey?: string;
  workspaceId: string;
  baseUrl: string;
  timeoutMs?: number;
  noisePatterns: string[];
  disableDefaultNoisePatterns: boolean;
  peerName: string;
  ownerObserveOthers: boolean;
  crossSessionSearch: boolean;
  enableMemoryCompatibilityTools: boolean;
  /** Register honcho_workspace_chat, which reads every participant's memory. Off by default. */
  enableWorkspaceChat: boolean;
  /** Save cron/heartbeat runs. Off by default: their prompts are machine text. */
  captureSystemRuns: boolean;
  recall: RecallConfig;
};

export type AgentConfigOverrides = Partial<Pick<HonchoConfig,
  "workspaceId" | "apiKey" | "baseUrl" | "timeoutMs" | "noisePatterns" |
  "disableDefaultNoisePatterns" | "ownerObserveOthers" | "crossSessionSearch" | "agentPeerId" | "toolScope"
>>;

function parseAgents(value: unknown): Record<string, AgentConfigOverrides> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("agents must be an object keyed by OpenClaw agent id");
  }
  const agents: Record<string, AgentConfigOverrides> = Object.create(null);
  const strings = ["workspaceId", "apiKey", "baseUrl", "agentPeerId"];
  const booleans = ["disableDefaultNoisePatterns", "ownerObserveOthers", "crossSessionSearch"];
  for (const [id, raw] of Object.entries(value)) {
    if (!/^[a-z0-9_-]+$/.test(id) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Invalid agent override: ${id}`);
    }
    const override = raw as Record<string, unknown>;
    for (const [key, v] of Object.entries(override)) {
      const valid = key === "toolScope" ? v === "observer" || v === "workspace"
        : strings.includes(key) ? typeof v === "string" && v.trim().length > 0
        : booleans.includes(key) ? typeof v === "boolean"
        : key === "timeoutMs" ? typeof v === "number" && Number.isFinite(v) && v > 0
        : key === "noisePatterns" ? Array.isArray(v) && v.every((p) => typeof p === "string")
        : false;
      if (!valid) throw new Error(`Invalid agents.${id}.${key}`);
      if ((key === "workspaceId" || key === "agentPeerId") && !/^[a-zA-Z0-9_-]{1,100}$/.test(v as string)) {
        throw new Error(`Invalid agents.${id}.${key}`);
      }
    }
    agents[id] = { ...override };
  }
  return agents;
}

/** Merge only declared overrides; invalid destinations never inherit another workspace. */
export function resolveForAgent(base: HonchoConfig, agentId: string): HonchoConfig {
  const override = base.agents && Object.hasOwn(base.agents, agentId) ? base.agents[agentId] : undefined;
  if (base.requireAgentMapping && !override?.workspaceId) throw new Error(`No explicit Honcho workspace mapping for agent ${agentId}`);
  if (!override) return { ...base, agents: undefined };
  const disable = override.disableDefaultNoisePatterns ?? base.disableDefaultNoisePatterns;
  const patterns = override.noisePatterns ?? base.noisePatterns.filter((p) => !DEFAULT_NOISE_PATTERNS.includes(p));
  return {
    ...base, ...override, agents: undefined,
    ...(override.apiKey ? { apiKey: resolveEnvVars(override.apiKey) } : {}),
    disableDefaultNoisePatterns: disable,
    noisePatterns: [...new Set([...(disable ? [] : DEFAULT_NOISE_PATTERNS), ...patterns])],
  };
}

function parseRecallScope(value: unknown, fallback: RecallScope): RecallScope {
  return typeof value === "string" && (RECALL_SCOPES as readonly string[]).includes(value)
    ? (value as RecallScope)
    : fallback;
}

/**
 * Resolve environment variable references in config values.
 * Supports ${ENV_VAR} syntax.
 */
function resolveEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, envVar) => {
    const envValue = process.env[envVar];
    if (!envValue) {
      throw new Error(`Environment variable ${envVar} is not set`);
    }
    return envValue;
  });
}

/**
 * Owner peer id, opt-in only: plugin config, then HONCHO_PEER_NAME, then
 * hosts.openclaw.peerName in ~/.honcho/config.json, then the legacy "owner".
 * The shared root peerName and $USER are ignored on purpose: other integrations
 * default to them in their own workspaces, and moving existing installs off
 * "owner" would orphan their conclusions.
 */
function resolvePeerName(configured: unknown): string {
  const explicit = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined);
  const fromConfig = explicit(configured);
  if (fromConfig) return fromConfig;
  const fromEnv = explicit(process.env.HONCHO_PEER_NAME);
  if (fromEnv) return fromEnv;
  try {
    const file = JSON.parse(readFileSync(configPath(), "utf-8")) as {
      hosts?: Record<string, { peerName?: unknown } | undefined>;
    };
    return explicit(file.hosts?.openclaw?.peerName) ?? "owner";
  } catch {
    return "owner";
  }
}

export const honchoConfigSchema = {
  parse(value: unknown): HonchoConfig {
    const cfg = (value ?? {}) as Record<string, unknown>;
    if (cfg.agentPeerId !== undefined && (typeof cfg.agentPeerId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(cfg.agentPeerId))) {
      throw new Error("Invalid agentPeerId");
    }

    // API key: plugin config, then HONCHO_API_KEY, then ~/.honcho/config.json,
    // the file honcho-cli and the other Honcho integrations share.
    let apiKey: string | undefined;
    let sharedBaseUrl: string | undefined;
    if (typeof cfg.apiKey === "string" && cfg.apiKey.length > 0) {
      apiKey = resolveEnvVars(cfg.apiKey);
    } else if (process.env.HONCHO_API_KEY) {
      apiKey = process.env.HONCHO_API_KEY;
    } else {
      const shared = loadConfig({ host: "openclaw" });
      apiKey = shared.apiKey || undefined;
      // A key from the shared file is only valid on the server that file names.
      if (apiKey) sharedBaseUrl = shared.baseUrl;
    }

    const disableDefaultNoisePatterns = cfg.disableDefaultNoisePatterns === true;
    const userPatterns = Array.isArray(cfg.noisePatterns)
      ? (cfg.noisePatterns as unknown[])
          .filter((p): p is string => typeof p === "string")
          .map((p) => p.trim())
          .filter((p) => p.length > 0)
      : [];
    const noisePatterns = [
      ...new Set([...(disableDefaultNoisePatterns ? [] : DEFAULT_NOISE_PATTERNS), ...userPatterns]),
    ];

    return {
      requireAgentMapping: cfg.requireAgentMapping === true,
      toolScope: cfg.toolScope === "workspace" ? "workspace" : "observer",
      agents: parseAgents(cfg.agents),
      agentPeerId: typeof cfg.agentPeerId === "string" && cfg.agentPeerId.trim() ? cfg.agentPeerId.trim() : undefined,
      apiKey,
      workspaceId:
        typeof cfg.workspaceId === "string" && cfg.workspaceId.length > 0
          ? cfg.workspaceId
          : process.env.HONCHO_WORKSPACE_ID ?? "openclaw",
      baseUrl:
        typeof cfg.baseUrl === "string" && cfg.baseUrl.length > 0
          ? cfg.baseUrl
          : process.env.HONCHO_BASE_URL ?? sharedBaseUrl ?? "https://api.honcho.dev",
      timeoutMs: (() => {
        if (typeof cfg.timeoutMs === "number" && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0) {
          return cfg.timeoutMs;
        }
        if (process.env.HONCHO_TIMEOUT_MS !== undefined) {
          const parsed = Number(process.env.HONCHO_TIMEOUT_MS);
          if (Number.isFinite(parsed) && parsed > 0) return parsed;
        }
        return undefined;
      })(),
      noisePatterns,
      disableDefaultNoisePatterns,
      peerName: resolvePeerName(cfg.peerName),
      ownerObserveOthers: typeof cfg.ownerObserveOthers === "boolean" ? cfg.ownerObserveOthers : false,
      crossSessionSearch: typeof cfg.crossSessionSearch === "boolean" ? cfg.crossSessionSearch : true,
      enableMemoryCompatibilityTools: cfg.enableMemoryCompatibilityTools === true,
      enableWorkspaceChat: cfg.enableWorkspaceChat === true,
      captureSystemRuns: cfg.captureSystemRuns === true,
      recall: (() => {
        const raw = (cfg.recall ?? {}) as Record<string, unknown>;
        const scopeName =
          typeof raw.scopeName === "string" && raw.scopeName.trim().length > 0
            ? raw.scopeName.trim()
            : undefined;
        const resolve = (value: unknown, fallback: RecallScope): RecallScope => {
          const parsed = parseRecallScope(value, fallback);
          // "scope" without a name has no boundary to apply. Fall back to the
          // session rather than silently widening to the whole workspace.
          return parsed === "scope" && !scopeName ? "session" : parsed;
        };
        return {
          automatic: resolve(raw.automatic, "workspace"),
          ask: resolve(raw.ask, "workspace"),
          scopeName,
        };
      })(),
    };
  },
};
