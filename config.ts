/**
 * Configuration for the Honcho memory plugin.
 *
 * Highest wins, per setting:
 *   1. OpenClaw's own plugin config (`plugins.entries.openclaw-honcho.config`)
 *   2. `HONCHO_*` environment variables
 *   3. `hosts.openclaw` in ~/.honcho/config.json, the block this plugin owns
 *      (apiKey or an OAuth grant, peerName, workspace, baseUrl)
 *   4. defaults: workspace `openclaw`, peer `owner`, Honcho cloud
 *
 * openclaw-honcho 1.7.0 read nothing from ~/.honcho/config.json, so core's
 * `openclawHonchoReader` migrates only the peer (`owner`) into the block.
 */

import {
  DEFAULT_BASE_URL,
  configPath,
  normalizeBaseUrl,
  openclawHonchoReader,
  pickCredential,
  readConfigFile,
  resolveConfig,
  type CredentialSource,
  type Env,
} from "@honcho-ai/harness-plugin-core";

export const HOST = "openclaw";
export const LEGACY_READER = openclawHonchoReader;

export const DEFAULT_WORKSPACE = "openclaw";

export const DEFAULT_NOISE_PATTERNS: string[] = [
  "HEARTBEAT_OK",
  "A scheduled reminder has been triggered",
  "Execute your Session Startup sequence now",
  "Queued messages from",
];

/**
 * Plugin-config keys removed in 1.8.0. OpenClaw validates plugin config
 * against the manifest schema, so they stay declared there (and are ignored
 * here) for one release, or an upgraded install would refuse to load.
 */
export const REMOVED_SETTINGS = [
  "timeoutMs",
  "ownerObserveOthers",
  "crossSessionSearch",
  "enableMemoryCompatibilityTools",
  "captureSystemRuns",
  "recall",
] as const;

/** Old env names still read, with a warning, for now; a later release drops them. */
const ENV_ALIASES: Array<[old: string, current: string]> = [["HONCHO_WORKSPACE_ID", "HONCHO_WORKSPACE"]];

/** Env vars read before 1.8.0 that no longer do anything. */
const REMOVED_ENV = ["HONCHO_TIMEOUT_MS"];

export type HonchoConfig = {
  /** The token sent to Honcho: an API key or an OAuth access token. */
  apiKey?: string;
  /** Where the token came from; `oauth` tokens are refreshed before use. */
  credentialSource?: "pluginConfig" | CredentialSource;
  workspaceId: string;
  baseUrl: string;
  peerName: string;
  noisePatterns: string[];
  disableDefaultNoisePatterns: boolean;
  /** Register honcho_workspace_chat, which reads every participant's memory. Off by default. */
  enableWorkspaceChat: boolean;
  /** Messages for the operator: removed settings and old env names that were used. */
  deprecations: string[];
};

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

function nonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

/** `process.env` with old names copied to their current ones, plus what was renamed. */
function aliasedEnv(env: Env): { env: Env; notes: string[] } {
  const out: Env = { ...env };
  const notes: string[] = [];
  for (const [old, current] of ENV_ALIASES) {
    if (!nonEmpty(env[old])) continue;
    if (!nonEmpty(env[current])) out[current] = env[old];
    notes.push(`${old} is deprecated; set ${current} instead. It still works for now; a later release stops reading it.`);
  }
  for (const name of REMOVED_ENV) {
    if (env[name] !== undefined) notes.push(`${name} is no longer read (removed in openclaw-honcho 1.8.0).`);
  }
  return { env: out, notes };
}

export function parseHonchoConfig(value: unknown, rawEnv: Env = process.env): HonchoConfig {
  const cfg = (value ?? {}) as Record<string, unknown>;
  const { env, notes } = aliasedEnv(rawEnv);
  const deprecations = [...notes];
  for (const key of REMOVED_SETTINGS) {
    if (key in cfg) {
      deprecations.push(
        `plugins.entries.openclaw-honcho.config.${key} was removed in openclaw-honcho 1.8.0 and is ignored; ` +
          `remove it with: openclaw config unset plugins.entries.openclaw-honcho.config.${key}`,
      );
    }
  }

  const file = readConfigFile(env);
  // Env and the shared block, as every Honcho plugin resolves them.
  const shared = resolveConfig(file, {
    host: HOST,
    env,
    defaults: { workspace: DEFAULT_WORKSPACE },
    legacy: LEGACY_READER,
  });

  const configuredUrl = nonEmpty(cfg.baseUrl);
  const baseUrl = configuredUrl ? normalizeBaseUrl(configuredUrl) : shared.baseUrl;

  let apiKey: string | undefined;
  let credentialSource: HonchoConfig["credentialSource"];
  const configuredKey = nonEmpty(cfg.apiKey);
  if (configuredKey) {
    apiKey = resolveEnvVars(configuredKey);
    credentialSource = "pluginConfig";
  } else {
    // HONCHO_API_KEY, else this plugin's grant (cloud only), else hosts.openclaw.apiKey.
    const cred = pickCredential(file, { host: HOST, baseUrl, env, legacy: LEGACY_READER });
    if (cred) {
      apiKey = cred.token;
      credentialSource = cred.source;
    }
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
    apiKey,
    credentialSource,
    workspaceId: nonEmpty(cfg.workspaceId) ?? shared.workspace,
    baseUrl: baseUrl || DEFAULT_BASE_URL,
    // The legacy reader keeps 1.7.0 installs (and new ones) on `owner`.
    peerName: nonEmpty(cfg.peerName) ?? shared.peerName,
    noisePatterns,
    disableDefaultNoisePatterns,
    enableWorkspaceChat: cfg.enableWorkspaceChat === true,
    deprecations,
  };
}

export const honchoConfigSchema = {
  parse(value: unknown): HonchoConfig {
    return parseHonchoConfig(value);
  },
};

/** ~/.honcho/config.json, or HONCHO_CONFIG_PATH. */
export function sharedConfigPath(env: Env = process.env): string {
  return configPath(env);
}
