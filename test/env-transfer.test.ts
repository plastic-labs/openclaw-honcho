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

  it("doesn't overwrite a workspace hosts.openclaw already has", async () => {
    mkdirSync(join(path(), ".."), { recursive: true });
    const original = JSON.stringify({ hosts: { openclaw: { workspace: "kept", peerName: "owner", schemaVersion: 2 } } }, null, 2);
    writeFileSync(path(), original);
    process.env.HONCHO_WORKSPACE_ID = "work";
    const { state } = await start();
    expect(state.cfg.workspaceId).toBe("kept");
    expect(state.cfg.envTransfers).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
    expect(readFileSync(path(), "utf8")).toBe(original);
  });

  it("is skipped when HONCHO_WORKSPACE or the plugin config's workspaceId is set", async () => {
    process.env.HONCHO_WORKSPACE_ID = "work";
    process.env.HONCHO_WORKSPACE = "new";
    expect((await start()).state.cfg).toMatchObject({ workspaceId: "new", envTransfers: [] });
    delete process.env.HONCHO_WORKSPACE;
    expect((await start({ workspaceId: "plugin" })).state.cfg).toMatchObject({ workspaceId: "plugin", envTransfers: [] });
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(path())).toBe(false);
  });
});
