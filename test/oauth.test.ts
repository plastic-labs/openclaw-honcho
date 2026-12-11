import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceSignIn, OAUTH_CLIENT_ID } from "../commands/cli.js";
import { createPluginState } from "../state.js";

let home = "";
let file = "";
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "openclaw-honcho-oauth-"));
  for (const k of ["HOME", ...Object.keys(process.env).filter((k) => k.startsWith("HONCHO_"))]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  process.env.HOME = home;
  process.env.OPENCLAW_HONCHO_PEERS_FILE = join(home, "peers.json");
  file = join(home, ".honcho", "config.json");
  mkdirSync(join(home, ".honcho"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENCLAW_HONCHO_PEERS_FILE;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("OAuth device sign-in", () => {
  it("saves this plugin's grant in hosts.openclaw and drops the block's key and server", async () => {
    writeFileSync(
      file,
      JSON.stringify({ apiKey: "top", hosts: { openclaw: { apiKey: "old", baseUrl: "http://x", peerName: "owner", schemaVersion: 2 }, pi: { apiKey: "pi" } } }),
    );
    const bodies: Record<string, string>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        bodies.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
        if (url.endsWith("/oauth/device_authorization")) {
          return json({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "https://app.honcho.dev/device", verification_uri_complete: "https://app.honcho.dev/device?code=ABCD-EFGH", expires_in: 600, interval: 0.01 });
        }
        return json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, scope: "write", token_type: "Bearer" });
      }),
    );
    const lines: string[] = [];
    const token = await deviceSignIn((l) => lines.push(l), file);

    expect(token).toBe("at-1");
    expect(bodies[0].client_id).toBe(OAUTH_CLIENT_ID);
    expect(bodies[0].client_id).toBe("openclaw-honcho");
    expect(lines.join("\n")).toContain("ABCD-EFGH");
    const after = JSON.parse(readFileSync(file, "utf-8"));
    expect(after.apiKey).toBe("top");
    expect(after.hosts.pi).toEqual({ apiKey: "pi" });
    expect(after.hosts.openclaw).toMatchObject({ peerName: "owner", oauth: { accessToken: "at-1", refreshToken: "rt-1", clientId: "openclaw-honcho" } });
    expect(after.hosts.openclaw).not.toHaveProperty("apiKey");
    expect(after.hosts.openclaw).not.toHaveProperty("baseUrl");
  });

  it("reports a denied sign-in and writes nothing", async () => {
    writeFileSync(file, "{}");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/oauth/device_authorization")
          ? json({ device_code: "dc", user_code: "X", verification_uri: "https://app.honcho.dev/device", expires_in: 600, interval: 0.01 })
          : json({ error: "access_denied" }, 400),
      ),
    );
    const lines: string[] = [];
    expect(await deviceSignIn((l) => lines.push(l), file)).toBeNull();
    expect(lines.join("\n")).toContain("access_denied");
    expect(readFileSync(file, "utf-8")).toBe("{}");
  });
});

describe("OAuth in the gateway", () => {
  it("refreshes a grant near expiry before the next request and sends the new token", async () => {
    const soon = Math.floor(Date.now() / 1000) + 30;
    writeFileSync(
      file,
      JSON.stringify({ hosts: { openclaw: { peerName: "owner", schemaVersion: 2, oauth: { accessToken: "old-at", refreshToken: "rt", accessExpiresAt: soon, clientId: "openclaw-honcho", scope: "write" } } } }),
    );
    const auth: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith("/oauth/token")) {
          return json({ access_token: "new-at", refresh_token: "rt-2", expires_in: 3600, scope: "write" });
        }
        const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
        auth.push(headers.get("authorization") ?? "");
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        return json({ id: body.id ?? "openclaw", workspace_id: "openclaw", metadata: {}, configuration: {}, created_at: "2026-12-07T00:00:00Z" });
      }),
    );
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const state = createPluginState({ pluginConfig: {}, config: { agents: { list: [] } }, logger } as never);
    expect(state.cfg.credentialSource).toBe("oauth");

    await state.ensureInitialized();

    expect(auth.length).toBeGreaterThan(0);
    expect(auth.every((a) => a === "Bearer new-at")).toBe(true);
    const after = JSON.parse(readFileSync(file, "utf-8"));
    expect(after.hosts.openclaw.oauth).toMatchObject({ accessToken: "new-at", refreshToken: "rt-2" });
  });
});
