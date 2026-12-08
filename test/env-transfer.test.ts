import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Start the plugin's state as a gateway does: a fresh module, so startup work runs again. */
async function start(pluginConfig: Record<string, unknown> = {}) {
  vi.resetModules();
  const { createPluginState } = await import("../state.js");
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const state = createPluginState({ pluginConfig, config: { agents: { list: [] } }, logger } as never);
  return { state, logger, lines: () => [...logger.info.mock.calls, ...logger.warn.mock.calls].map((c) => String(c[0])) };
}

describe("HONCHO_WORKSPACE_ID is copied into hosts.openclaw once", () => {
  const prev = { ...process.env };

  beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_")) delete process.env[k];
    process.env.HONCHO_CONFIG_PATH = join(process.env.HOME!, ".honcho", `config-${Math.random().toString(36).slice(2)}.json`);
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_")) delete process.env[k];
    Object.assign(process.env, Object.fromEntries(Object.entries(prev).filter(([k]) => k.startsWith("HONCHO_"))));
  });
  const path = () => process.env.HONCHO_CONFIG_PATH!;
  const read = () => JSON.parse(readFileSync(path(), "utf8"));

  it("creates the file when missing, logs the move once, and never reads the old name again", async () => {
    process.env.HONCHO_WORKSPACE_ID = "work";
    expect(existsSync(path())).toBe(false);

    const first = await start();
    expect(first.state.cfg.workspaceId).toBe("work");
    await vi.waitFor(() => expect(existsSync(path())).toBe(true));
    const saved = JSON.parse(readFileSync(path(), "utf8"));
    expect(saved.hosts.openclaw).toMatchObject({ workspace: "work", schemaVersion: 2 });
    expect(Object.keys(saved)).toEqual(["hosts"]);
    await vi.waitFor(() =>
      expect(first.lines().join("\n")).toMatch(/Moved your Honcho settings into hosts\.openclaw.*HONCHO_WORKSPACE_ID=work → hosts\.openclaw\.workspace.*no longer read; you can delete it/),
    );

    // Second start: nothing to transfer, nothing logged about it, the file wins.
    const before = readFileSync(path(), "utf8");
    const second = await start();
    expect(second.state.cfg.envTransfers).toEqual([]);
    expect(second.lines().join("\n")).not.toMatch(/HONCHO_WORKSPACE_ID/);
    expect(readFileSync(path(), "utf8")).toBe(before);

    // The old name changing later is not read; one line says to rename it.
    process.env.HONCHO_WORKSPACE_ID = "other";
    const third = await start();
    expect(third.state.cfg.workspaceId).toBe("work");
    expect(third.lines().filter((l) => l.includes("HONCHO_WORKSPACE_ID"))).toHaveLength(1);
    expect(third.lines().join("\n")).toMatch(/HONCHO_WORKSPACE_ID=other is no longer read.*rename it to HONCHO_WORKSPACE/);
    expect(readFileSync(path(), "utf8")).toBe(before);
  });

  it("leaves the top level and other hosts byte-identical", async () => {
    const original = {
      apiKey: "hch-top-level",
      peerName: "someone",
      sessions: { "/repo": "chat" },
      hosts: { claude_code: { peerName: "someone", workspace: "agents", schemaVersion: 2 }, pi: { workspace: "pi-ws" } },
    };
    mkdirSync(join(path(), ".."), { recursive: true });
    writeFileSync(path(), JSON.stringify(original, null, 2));
    process.env.HONCHO_WORKSPACE_ID = "work";

    await start();
    await vi.waitFor(() => expect(read().hosts.openclaw?.workspace).toBe("work"));
    const after = read();
    const { hosts, ...top } = after;
    const { hosts: origHosts, ...origTop } = original;
    expect(JSON.stringify(top)).toBe(JSON.stringify(origTop));
    expect(JSON.stringify(hosts.claude_code)).toBe(JSON.stringify(origHosts.claude_code));
    expect(JSON.stringify(hosts.pi)).toBe(JSON.stringify(origHosts.pi));
  });
});

describe("the honcho CLI's top-level sign-in is never used, only noticed", () => {
  const prev = { ...process.env };
  beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_")) delete process.env[k];
    process.env.HONCHO_CONFIG_PATH = join(process.env.HOME!, ".honcho", `config-${Math.random().toString(36).slice(2)}.json`);
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("HONCHO_")) delete process.env[k];
    Object.assign(process.env, Object.fromEntries(Object.entries(prev).filter(([k]) => k.startsWith("HONCHO_"))));
  });
  const path = () => process.env.HONCHO_CONFIG_PATH!;
  const write = (file: unknown) => {
    mkdirSync(join(process.env.HOME!, ".honcho"), { recursive: true });
    writeFileSync(path(), JSON.stringify(file, null, 2));
  };
  const read = () => JSON.parse(readFileSync(path(), "utf8"));
  const NOTICE = /has no Honcho key of its own.*honcho CLI's sign-in.*isn't shared.*openclaw honcho setup/;
  const OTHER = { claude_code: { apiKey: "cc-key", workspace: "claude_code", schemaVersion: 2 } };

  it.each([
    ["a top-level apiKey", { apiKey: "hch-cli", environmentUrl: "http://localhost:8000" }],
    ["auth.apiKey", { auth: { apiKey: "hch-cli" } }],
    ["the CLI's OAuth grant", { oauth: { accessToken: "at", refreshToken: "rt", clientId: "honcho-cli" } }],
  ])("%s: the notice replaces 'not signed in', the key is never used, and the file outside the block is untouched", async (_n, top) => {
    write({ ...top, hosts: { ...OTHER } });
    const { state, lines } = await start();
    expect(state.cfg.apiKey).toBeUndefined();
    expect(state.cfg.baseUrl).toBe("https://api.honcho.dev");
    expect(state.cfg.cliSignInOnly).toBe(true);
    expect(lines().filter((l) => NOTICE.test(l))).toHaveLength(1);
    expect(lines().join("\n")).not.toMatch(/not signed in/);
    await vi.waitFor(() => expect(read().hosts.openclaw?.schemaVersion).toBe(2));
    const { hosts, ...rest } = read();
    expect(JSON.stringify(rest)).toBe(JSON.stringify(top));
    expect(JSON.stringify(hosts.claude_code)).toBe(JSON.stringify(OTHER.claude_code));
    expect(hosts.openclaw.apiKey).toBeUndefined();
  });

  it("no notice when OpenClaw has its own credential, or when the file has no top-level sign-in", async () => {
    const top = { apiKey: "hch-cli" };
    const cases: Array<[string, () => void, Record<string, unknown>]> = [
      ["plugin-config key", () => write(top), { apiKey: "plugin-key" }],
      ["HONCHO_API_KEY", () => { write(top); process.env.HONCHO_API_KEY = "env-key"; }, {}],
      ["block apiKey", () => write({ ...top, hosts: { openclaw: { apiKey: "block-key", schemaVersion: 2 } } }), {}],
      ["no top-level sign-in", () => write({ peerName: "someone" }), {}],
    ];
    for (const [name, setup, pluginConfig] of cases) {
      delete process.env.HONCHO_API_KEY;
      setup();
      const { state, lines } = await start(pluginConfig);
      expect(state.cfg.cliSignInOnly, name).toBe(false);
      expect(lines().some((l) => NOTICE.test(l)), name).toBe(false);
      expect(state.cfg.apiKey, name).not.toBe("hch-cli");
    }
  });
});
