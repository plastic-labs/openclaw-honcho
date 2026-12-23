import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const answers: string[] = [];
vi.mock("node:readline", () => ({
  createInterface: () => ({ question: (_q: string, cb: (a: string) => void) => cb(answers.shift() ?? ""), close: () => {} }),
}));

import { registerCli } from "../commands/cli.js";
import { createPluginState } from "../state.js";

const REF = { source: "env", provider: "default", id: "HONCHO_REF_KEY" };
const OPENCLAW = { secrets: { providers: { default: { source: "env" } } }, agents: { list: [] } };

let home = "";
let configFile = "";
let auth: string[] = [];
let savedHome: string | undefined;

beforeEach(() => {
  savedHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), "openclaw-honcho-ref-"));
  process.env.HOME = home;
  process.env.HONCHO_API_KEY = "another-account";
  configFile = join(home, ".openclaw", "openclaw.json");
  mkdirSync(join(home, ".openclaw", "workspace"), { recursive: true });
  auth = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      auth.push(new Headers(input instanceof Request ? input.headers : init?.headers).get("authorization") ?? "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      return new Response(
        JSON.stringify({ id: body.id ?? "openclaw", workspace_id: "openclaw", metadata: {}, configuration: {}, created_at: "2026-12-07T00:00:00Z" }),
        { headers: { "content-type": "application/json" } },
      );
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.HONCHO_API_KEY;
  delete process.env.HONCHO_REF_KEY;
  process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

function plugin() {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const actions: Record<string, (...args: any[]) => Promise<void>> = {};
  let name = "";
  const command: any = {
    command: (n: string) => ((name = n.split(" ")[0]), command),
    description: () => command,
    option: () => command,
    action: (fn: (...args: any[]) => Promise<void>) => ((actions[name] = fn), command),
  };
  const api = {
    pluginConfig: { apiKey: REF },
    config: OPENCLAW,
    logger,
    registerCli: (fn: (ctx: any) => void) => fn({ program: command, workspaceDir: join(home, ".openclaw", "workspace") }),
  } as never;
  const state = createPluginState(api);
  registerCli(api, state);
  return { state, actions };
}

describe("apiKey as a SecretRef", () => {
  it("sends nothing while the ref is unresolved, even with another key around", async () => {
    await expect(plugin().state.ensureInitialized()).rejects.toThrow("did not resolve");
    expect(auth).toEqual([]);
  });

  it("CLI commands send the key behind the ref, or nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await plugin().actions.status();
    expect(error).toHaveBeenCalledOnce();
    expect(auth).toEqual([]);

    process.env.HONCHO_REF_KEY = "from-ref";
    await plugin().actions.status();
    expect(new Set(auth)).toEqual(new Set(["Bearer from-ref"]));
  });

  it.each([
    ["setup", {}, ["y"]],
    // 2) paste a key, Enter keeps the ref; Enter for workspace and name.
    ["setup --reconfigure", { reconfigure: true }, ["2", "", "", "", "y"]],
  ])("%s uploads with the key behind the ref and never writes it to disk", async (_name, options, input) => {
    process.env.HONCHO_REF_KEY = "from-ref";
    writeFileSync(configFile, JSON.stringify({ ...OPENCLAW, plugins: { entries: { "openclaw-honcho": { config: { apiKey: REF } } } } }));
    writeFileSync(join(home, ".openclaw", "workspace", "USER.md"), "Likes tea.");
    answers.splice(0, answers.length, ...input);

    await plugin().actions.setup(options);

    expect(new Set(auth)).toEqual(new Set(["Bearer from-ref"]));
    const saved = readFileSync(configFile, "utf-8");
    expect(JSON.parse(saved).plugins.entries["openclaw-honcho"].config.apiKey).toEqual(REF);
    expect(saved).not.toContain("from-ref");
    const shared = join(home, ".honcho", "config.json");
    if (existsSync(shared)) expect(readFileSync(shared, "utf-8")).not.toContain("from-ref");
  });
});
