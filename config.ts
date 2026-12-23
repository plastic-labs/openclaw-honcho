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
  effectiveBlock,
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

/**
 * Env names 1.7.0 read that 1.8.0 copies into hosts.openclaw once, at the first
 * start, and never reads again: `old` → `hosts.openclaw.<field>`, skipped when
 * `current`, the plugin config's `pluginKey` or the block already says.
 */
const ENV_TRANSFERS = [
  { old: "HONCHO_WORKSPACE_ID", current: "HONCHO_WORKSPACE", field: "workspace", pluginKey: "workspaceId" },
] as const;

/** An old env value to write into hosts.openclaw at startup. */
export type EnvTransfer = { old: string; field: "workspace"; value: string };

/** Env vars read before 1.8.0 that no longer do anything. */
const REMOVED_ENV = ["HONCHO_TIMEOUT_MS"];

export type HonchoConfig = {
  /** The token sent to Honcho: an API key or an OAuth access token. */
  apiKey?: string;
  /** Where the token came from; `oauth` tokens are refreshed before use. */
  credentialSource?: "pluginConfig" | CredentialSource;
  /** The plugin config's apiKey is a SecretRef that did not resolve. No other credential replaces it. */
  apiKeyUnresolved: boolean;
  workspaceId: string;
  baseUrl: string;
  peerName: string;
  noisePatterns: string[];
  disableDefaultNoisePatterns: boolean;
  /** Register honcho_workspace_chat, which reads every participant's memory. Off by default. */
  enableWorkspaceChat: boolean;
  /** Messages for the operator: removed settings and old env names that were used. */
  deprecations: string[];
  /** Old env values this start copies into hosts.openclaw (already in effect for this run). */
  envTransfers: EnvTransfer[];
  /**
   * No credential resolved, but the shared file holds the honcho CLI's sign-in
   * (a top-level key or grant). It is never read; startup says why.
   */
  cliSignInOnly: boolean;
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

export function parseHonchoConfig(value: unknown, env: Env = process.env): HonchoConfig {
  const cfg = (value ?? {}) as Record<string, unknown>;
  const deprecations: string[] = [];
  for (const name of REMOVED_ENV) {
    if (env[name] !== undefined) deprecations.push(`${name} is no longer read (removed in openclaw-honcho 1.8.0).`);
  }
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

  // Old env names: copied once into an empty field, else never read again.
  const block = effectiveBlock(file, HOST, LEGACY_READER);
  const envTransfers: EnvTransfer[] = [];
  for (const t of ENV_TRANSFERS) {
    const old = nonEmpty(env[t.old]);
    if (!old || nonEmpty(env[t.current]) || nonEmpty(cfg[t.pluginKey]) || nonEmpty(block[t.field])) continue;
    envTransfers.push({ old: t.old, field: t.field, value: old });
  }
  const transferred = (field: EnvTransfer["field"]) => envTransfers.find((t) => t.field === field)?.value;
  const workspaceId = nonEmpty(cfg.workspaceId) ?? transferred("workspace") ?? shared.workspace;
  for (const t of ENV_TRANSFERS) {
    const old = nonEmpty(env[t.old]);
    if (!old || nonEmpty(env[t.current]) || transferred(t.field) || old === workspaceId) continue;
    deprecations.push(
      `${t.old}=${old} is no longer read (1.8.0 copies it into hosts.${HOST}.${t.field} once); the workspace in use is "${workspaceId}". ` +
        `Delete it, or rename it to ${t.current} to set the workspace from the environment.`,
    );
  }

  const configuredUrl = nonEmpty(cfg.baseUrl);
  const baseUrl = configuredUrl ? normalizeBaseUrl(configuredUrl) : shared.baseUrl;

  let apiKey: string | undefined;
  let credentialSource: HonchoConfig["credentialSource"];
  const configuredKey = nonEmpty(cfg.apiKey);
  // OpenClaw hands over the key a SecretRef points to, or the ref itself when it has none.
  const apiKeyUnresolved = isRecord(cfg.apiKey);
  if (configuredKey) {
    apiKey = resolveEnvVars(configuredKey);
    credentialSource = "pluginConfig";
  } else if (!apiKeyUnresolved) {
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
    apiKeyUnresolved,
    workspaceId,
    baseUrl: baseUrl || DEFAULT_BASE_URL,
    // The legacy reader keeps 1.7.0 installs (and new ones) on `owner`.
    peerName: nonEmpty(cfg.peerName) ?? shared.peerName,
    noisePatterns,
    disableDefaultNoisePatterns,
    enableWorkspaceChat: cfg.enableWorkspaceChat === true,
    deprecations,
    envTransfers,
    cliSignInOnly: !apiKey && !apiKeyUnresolved && hasCliSignIn(file),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The honcho CLI's sign-in at the top level of the shared file: `apiKey`,
 * `auth.apiKey`, or an OAuth grant. Only detected, never read: no released
 * openclaw-honcho used it, so using it now would start capture for users who
 * never gave OpenClaw a key.
 */
export function hasCliSignIn(file: Record<string, unknown>): boolean {
  const auth = isRecord(file.auth) ? file.auth : {};
  const grant = isRecord(file.oauth) ? file.oauth : isRecord(auth.oauth) ? auth.oauth : undefined;
  return Boolean(nonEmpty(file.apiKey) ?? nonEmpty(auth.apiKey) ?? (grant && nonEmpty(grant.accessToken)));
}

/** What startup logs when only the honcho CLI is signed in. */
export const CLI_SIGN_IN_NOTICE =
  "OpenClaw has no Honcho key of its own (the honcho CLI's sign-in in ~/.honcho/config.json isn't shared). Run `openclaw honcho setup` to sign in.";

/** Why Honcho is off while `apiKeyUnresolved` is set. */
export const UNRESOLVED_KEY_NOTICE =
  "plugins.entries.openclaw-honcho.config.apiKey is a SecretRef (or ${VAR}) that did not resolve, so nothing is sent to Honcho. Fix the secret, then restart the gateway.";

export const honchoConfigSchema = {
  parse(value: unknown): HonchoConfig {
    return parseHonchoConfig(value);
  },
};

/** ~/.honcho/config.json, or HONCHO_CONFIG_PATH. */
export function sharedConfigPath(env: Env = process.env): string {
  return configPath(env);
}
