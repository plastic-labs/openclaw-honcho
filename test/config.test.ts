import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { migrateHost } from "@honcho-ai/harness-plugin-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOST, LEGACY_READER, REMOVED_SETTINGS, honchoConfigSchema, parseHonchoConfig } from "../config.js";

/** Run with HOME at a fresh temp dir and every HONCHO_* variable cleared. */
function isolatedEnv() {
  const keys = Object.keys(process.env).filter((k) => k.startsWith("HONCHO_")).concat(["HOME", "USER"]);
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const home = mkdtempSync(join(tmpdir(), "openclaw-honcho-cfg-"));
  for (const k of keys) delete process.env[k];
  process.env.HOME = home;
  process.env.USER = "someone";
  const file = join(home, ".honcho", "config.json");
  return {
    home,
    file,
    write(content: unknown) {
      mkdirSync(join(home, ".honcho"), { recursive: true });
      writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
    },
    restore() {
      for (const k of Object.keys(process.env).filter((k) => k.startsWith("HONCHO_"))) delete process.env[k];
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

describe("Honcho configuration", () => {
  let env: ReturnType<typeof isolatedEnv>;
  beforeEach(() => {
    env = isolatedEnv();
  });
  afterEach(() => env.restore());

  it("defaults: workspace openclaw, peer owner, Honcho cloud, no key, workspace chat only when enabled", () => {
    const cfg = honchoConfigSchema.parse({});
    expect(cfg).toMatchObject({
      workspaceId: "openclaw",
      peerName: "owner",
      baseUrl: "https://api.honcho.dev",
      enableWorkspaceChat: false,
      deprecations: [],
    });
    expect(cfg.apiKey).toBeUndefined();
    expect(honchoConfigSchema.parse({ enableWorkspaceChat: true }).enableWorkspaceChat).toBe(true);
  });

  it("peer: plugin config, then HONCHO_PEER_NAME, then hosts.openclaw, else owner — never $USER or the top level", () => {
    expect(honchoConfigSchema.parse({ peerName: "  " }).peerName).toBe("owner");
    expect(honchoConfigSchema.parse({ peerName: " emilien " }).peerName).toBe("emilien");

    env.write({ peerName: "shared" });
    expect(honchoConfigSchema.parse({}).peerName).toBe("owner");

    // A block this plugin already owns (marked schema 2) is read as written.
    env.write({ peerName: "shared", hosts: { openclaw: { peerName: "host", schemaVersion: 2 } } });
    expect(honchoConfigSchema.parse({}).peerName).toBe("host");

    process.env.HONCHO_PEER_NAME = "env";
    expect(honchoConfigSchema.parse({}).peerName).toBe("env");
    expect(honchoConfigSchema.parse({ peerName: "plugin" }).peerName).toBe("plugin");
  });

  it("workspace: plugin config, then HONCHO_WORKSPACE, then hosts.openclaw, else openclaw", () => {
    env.write({ hosts: { openclaw: { workspace: "from-block", schemaVersion: 2 } } });
    expect(parseHonchoConfig({}).workspaceId).toBe("from-block");
    process.env.HONCHO_WORKSPACE = "new-name";
    expect(parseHonchoConfig({}).workspaceId).toBe("new-name");
    expect(parseHonchoConfig({ workspaceId: "plugin" }).workspaceId).toBe("plugin");
  });

  it("HONCHO_WORKSPACE_ID fills an empty workspace once, as a transfer for this start", () => {
    process.env.HONCHO_WORKSPACE_ID = "old-name";
    const cfg = parseHonchoConfig({});
    expect(cfg.workspaceId).toBe("old-name");
    expect(cfg.envTransfers).toEqual([{ old: "HONCHO_WORKSPACE_ID", field: "workspace", value: "old-name" }]);
    expect(cfg.deprecations).toEqual([]);
  });

  it("HONCHO_WORKSPACE_ID is not transferred over HONCHO_WORKSPACE, a plugin workspaceId or a block workspace", () => {
    process.env.HONCHO_WORKSPACE_ID = "old-name";
    process.env.HONCHO_WORKSPACE = "new-name";
    expect(parseHonchoConfig({})).toMatchObject({ workspaceId: "new-name", envTransfers: [], deprecations: [] });
    delete process.env.HONCHO_WORKSPACE;

    expect(parseHonchoConfig({ workspaceId: "plugin" })).toMatchObject({ workspaceId: "plugin", envTransfers: [] });

    env.write({ hosts: { openclaw: { workspace: "from-block", schemaVersion: 2 } } });
    const cfg = parseHonchoConfig({});
    expect(cfg).toMatchObject({ workspaceId: "from-block", envTransfers: [] });
  });

  it("after the transfer, HONCHO_WORKSPACE_ID is never read; a different value gets one rename line", () => {
    env.write({ hosts: { openclaw: { workspace: "work", schemaVersion: 2 } } });
    process.env.HONCHO_WORKSPACE_ID = "work";
    expect(parseHonchoConfig({}).deprecations).toEqual([]);

    process.env.HONCHO_WORKSPACE_ID = "elsewhere";
    const cfg = parseHonchoConfig({});
    expect(cfg.workspaceId).toBe("work");
    expect(cfg.envTransfers).toEqual([]);
    expect(cfg.deprecations).toHaveLength(1);
    expect(cfg.deprecations[0]).toMatch(/HONCHO_WORKSPACE_ID=elsewhere is no longer read.*"work".*rename it to HONCHO_WORKSPACE/);
  });

  it("reports removed settings and env vars instead of failing", () => {
    process.env.HONCHO_TIMEOUT_MS = "60000";
    const cfg = parseHonchoConfig({
      timeoutMs: 5000,
      recall: { automatic: "session" },
      captureSystemRuns: true,
      ownerObserveOthers: true,
      crossSessionSearch: false,
      enableMemoryCompatibilityTools: true,
    });
    const notes = cfg.deprecations.join("\n");
    for (const key of REMOVED_SETTINGS) expect(notes).toContain(`config.${key} was removed`);
    expect(notes).toContain("HONCHO_TIMEOUT_MS is no longer read");
  });

  it("the manifest still declares every removed setting, so an upgraded install validates", () => {
    const require = createRequire(import.meta.url);
    const manifest = require("../openclaw.plugin.json") as { configSchema: { properties: Record<string, unknown> } };
    for (const key of REMOVED_SETTINGS) expect(manifest.configSchema.properties).toHaveProperty(key);
  });

  it("credential: plugin config key wins, then HONCHO_API_KEY, then this plugin's grant, then hosts.openclaw.apiKey", () => {
    const grant = { accessToken: "grant-token", refreshToken: "r", accessExpiresAt: 4102444800, clientId: "openclaw-honcho", scope: "write" };
    env.write({ apiKey: "top-level-key", hosts: { openclaw: { apiKey: "block-key", schemaVersion: 2 } } });
    expect(parseHonchoConfig({})).toMatchObject({ apiKey: "block-key", credentialSource: "apiKey" });

    env.write({ apiKey: "top-level-key", hosts: { openclaw: { oauth: grant, schemaVersion: 2 } } });
    expect(parseHonchoConfig({})).toMatchObject({ apiKey: "grant-token", credentialSource: "oauth" });
    // A grant is for Honcho cloud only.
    expect(parseHonchoConfig({ baseUrl: "http://localhost:8000" }).apiKey).toBeUndefined();

    process.env.HONCHO_API_KEY = "env-key";
    expect(parseHonchoConfig({})).toMatchObject({ apiKey: "env-key", credentialSource: "env" });
    expect(parseHonchoConfig({ apiKey: "plugin-key" })).toMatchObject({ apiKey: "plugin-key", credentialSource: "pluginConfig" });
  });

  it("an unresolved SecretRef apiKey never falls back to another credential", () => {
    env.write({ apiKey: "top-level-key", hosts: { openclaw: { apiKey: "block-key", schemaVersion: 2 } } });
    process.env.HONCHO_API_KEY = "env-key";
    const cfg = parseHonchoConfig({ apiKey: { source: "env", provider: "default", id: "MISSING" } });
    expect(cfg).toMatchObject({ apiKeyUnresolved: true, cliSignInOnly: false });
    expect(cfg.apiKey).toBeUndefined();
  });

  it("never reads the honcho CLI's top-level key or URL (1.7.0 didn't either)", () => {
    env.write({ apiKey: "hch-shared", environmentUrl: "http://localhost:8000" });
    const cfg = parseHonchoConfig({});
    expect(cfg.apiKey).toBeUndefined();
    expect(cfg.baseUrl).toBe("https://api.honcho.dev");
  });
});

/* ── M1: migrating a 1.7.0 install ──────────────────────────────────────── */

type Fixture = { name: string; host: string; file: Record<string, unknown>; want: Record<string, unknown> };

function loadFixtures(): Fixture[] {
  // Recorded from openclaw-honcho 1.7.0 in @honcho-ai/harness-plugin-core's tests.
  const path = join(__dirname, "fixtures", "legacy-openclaw-honcho.json");
  return JSON.parse(readFileSync(path, "utf-8")) as Fixture[];
}

describe("M1: upgrade from 1.7.0 (core fixtures)", () => {
  let env: ReturnType<typeof isolatedEnv>;
  beforeEach(() => {
    env = isolatedEnv();
  });
  afterEach(() => env.restore());

  for (const fx of loadFixtures()) {
    it(fx.name, async () => {
      const other = { claude_code: { apiKey: "cc-key", peerName: "someone-else", schemaVersion: 2 } };
      const before = { ...fx.file, hosts: { ...((fx.file.hosts as object) ?? {}), ...other } };
      env.write(before);

      // What the plugin resolves before and after migrating must be what 1.7.0 used.
      const resolvedBefore = parseHonchoConfig({});
      expect(resolvedBefore.workspaceId).toBe(fx.want.workspace);
      expect(resolvedBefore.peerName).toBe(fx.want.peerName);
      expect(resolvedBefore.baseUrl).toBe(fx.want.baseUrl);
      expect(resolvedBefore.apiKey ?? null).toBe(fx.want.apiKey);

      await migrateHost(env.file, HOST, [], LEGACY_READER);
      const after = JSON.parse(readFileSync(env.file, "utf-8"));

      // Top level and other hosts untouched, byte for byte.
      const { hosts: hostsAfter, ...topAfter } = after;
      const { hosts: hostsBefore, ...topBefore } = before as Record<string, any>;
      expect(JSON.stringify(topAfter)).toBe(JSON.stringify(topBefore));
      expect(JSON.stringify(hostsAfter.claude_code)).toBe(JSON.stringify(hostsBefore.claude_code));

      expect(hostsAfter.openclaw.schemaVersion).toBe(2);
      expect(hostsAfter.openclaw.peerName).toBe("owner");

      const resolvedAfter = parseHonchoConfig({});
      expect(resolvedAfter).toMatchObject({
        workspaceId: resolvedBefore.workspaceId,
        peerName: resolvedBefore.peerName,
        baseUrl: resolvedBefore.baseUrl,
      });
      expect(resolvedAfter.apiKey).toBe(resolvedBefore.apiKey);

      // Idempotent: a second run writes nothing.
      const snapshot = readFileSync(env.file, "utf-8");
      expect(await migrateHost(env.file, HOST, [], LEGACY_READER)).toEqual([]);
      expect(readFileSync(env.file, "utf-8")).toBe(snapshot);
    });
  }

  it("leaves a file written by a newer schema alone", async () => {
    const newer = { schemaVersion: 3, hosts: { openclaw: { peerName: "future" } } };
    env.write(newer);
    const raw = readFileSync(env.file, "utf-8");
    expect(await migrateHost(env.file, HOST, [], LEGACY_READER)).toEqual([]);
    expect(readFileSync(env.file, "utf-8")).toBe(raw);
  });

  it("the plugin config in openclaw.json still wins after migration", async () => {
    env.write({});
    await migrateHost(env.file, HOST, [], LEGACY_READER);
    const cfg = parseHonchoConfig({ apiKey: "hc-plugin", workspaceId: "mine", baseUrl: "https://self.example", peerName: "me" });
    expect(cfg).toMatchObject({ apiKey: "hc-plugin", workspaceId: "mine", baseUrl: "https://self.example", peerName: "me" });
  });
});

/* ── M2: one shared file, several plugins ───────────────────────────────── */

describe("M2: shared ~/.honcho/config.json", () => {
  let env: ReturnType<typeof isolatedEnv>;
  beforeEach(() => {
    env = isolatedEnv();
  });
  afterEach(() => env.restore());

  it("migrating openclaw alongside the other plugins' blocks clobbers none of them", async () => {
    const seed = {
      apiKey: "top-key",
      peerName: "top-peer",
      sessions: { "/Users/u": "home" },
      hosts: {
        claude_code: { apiKey: "cc", peerName: "abby", workspace: "agents", schemaVersion: 2 },
        opencode: { oauth: { accessToken: "oc", refreshToken: "r", accessExpiresAt: 1, clientId: "opencode-honcho", scope: "write" }, schemaVersion: 2 },
        pi: { apiKey: "pi-key", workspace: "pi" },
      },
    };
    env.write(seed);
    await Promise.all([
      migrateHost(env.file, HOST, [], LEGACY_READER),
      migrateHost(env.file, HOST, [], LEGACY_READER),
    ]);
    const after = JSON.parse(readFileSync(env.file, "utf-8"));
    expect(after.apiKey).toBe("top-key");
    expect(after.peerName).toBe("top-peer");
    expect(after.sessions).toEqual(seed.sessions);
    for (const h of ["claude_code", "opencode", "pi"] as const) expect(after.hosts[h]).toEqual(seed.hosts[h]);
    expect(after.hosts.openclaw).toEqual({ peerName: "owner", schemaVersion: 2 });
  });

  it("refuses to write over a file it cannot parse", async () => {
    env.write('{"hosts": {"claude_code": {"apiKey": "k"}},');
    await expect(migrateHost(env.file, HOST, [], LEGACY_READER)).rejects.toThrow();
    expect(readFileSync(env.file, "utf-8")).toBe('{"hosts": {"claude_code": {"apiKey": "k"}},');
  });
});

describe("test isolation (test/setup.ts)", () => {
  it("every test file runs with a temporary HOME, never the real one", async () => {
    const { userInfo } = await import("node:os");
    const { configPath } = await import("@honcho-ai/harness-plugin-core");
    const { resolvePeersFilePath } = await import("../peers.js");
    const realHome = userInfo().homedir;
    expect(process.env.HOME).not.toBe(realHome);
    expect(process.env.HOME).toContain("openclaw-honcho-test-home-");
    expect(configPath().startsWith(join(realHome, ".honcho"))).toBe(false);
    expect(resolvePeersFilePath().startsWith(join(realHome, ".honcho"))).toBe(false);
  });
});
