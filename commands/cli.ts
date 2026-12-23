import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  OAuthError,
  isCloud,
  pollForToken,
  readConfigFile,
  readGrant,
  requestDeviceCode,
  saveGrant,
  saveHost,
  suggestPeerName,
} from "@honcho-ai/harness-plugin-core";
import { HOST, LEGACY_READER, sharedConfigPath } from "../config.js";
import { createHonchoClient } from "../honcho-client.js";
// @ts-ignore - resolved by openclaw runtime
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { configuredAgentIds } from "../helpers.js";
import type { PluginState } from "../state.js";

/* ── Upload manifest ─────────────────────────────────────────────────── */

type ManifestEntry = { sha256: string; uploadedAt: string; baseUrl: string; workspaceId: string };
type UploadManifest = Record<string, ManifestEntry>;

const MANIFEST_PATH = () => path.join(os.homedir(), ".openclaw", ".upload-manifest.json");

function loadManifest(): UploadManifest {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH(), "utf-8"));
  } catch {
    return {};
  }
}

function saveManifest(manifest: UploadManifest): void {
  const dir = path.dirname(MANIFEST_PATH());
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(MANIFEST_PATH(), JSON.stringify(manifest, null, 2));
}

function contentHash(content: Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/** OAuth client registered for this plugin in Honcho cloud. */
export const OAUTH_CLIENT_ID = "openclaw-honcho";

/**
 * Browser sign-in to Honcho cloud (device code). The grant goes into
 * hosts.openclaw in ~/.honcho/config.json, where the gateway refreshes it.
 * Returns the access token, or null when sign-in did not finish.
 */
export async function deviceSignIn(
  log: (line: string) => void = console.log,
  sharedPath: string = sharedConfigPath(),
): Promise<string | null> {
  try {
    const device = await requestDeviceCode({ clientId: OAUTH_CLIENT_ID, source: HOST });
    log(`\nOpen ${device.verificationUriComplete}`);
    log(`and confirm the code ${device.userCode}. Waiting for approval…`);
    const tokens = await pollForToken(device, { clientId: OAUTH_CLIENT_ID });
    await saveGrant(sharedPath, HOST, tokens);
    log(`\n✓ Signed in. Saved to hosts.${HOST} in ${sharedPath}`);
    return tokens.accessToken;
  } catch (error) {
    const reason = error instanceof OAuthError ? error.code : error instanceof Error ? error.message : String(error);
    log(`\n! Sign-in did not finish (${reason}). Run \`openclaw honcho setup --reconfigure\` to try again.`);
    return null;
  }
}

export function registerCli(api: OpenClawPluginApi, state: PluginState): void {
  api.registerCli(
    ({ program, workspaceDir }) => {
      const cmd = program.command("honcho").description("Honcho memory commands");

      cmd
        .command("setup")
        .description("Sign in to Honcho (or set an API key) and upload memory files to Honcho")
        .option("--reconfigure", "Force re-entry of all configuration values")
        .action(async (options: { reconfigure?: boolean }) => {
          const configDir = path.join(os.homedir(), ".openclaw");
          const configPath = path.join(configDir, "openclaw.json");

          // Load existing config to use as defaults
          let config: Record<string, unknown> = {};
          if (fs.existsSync(configPath)) {
            try { config = JSON.parse(fs.readFileSync(configPath, "utf-8")); } catch { /* use empty */ }
          }
          const existingPluginCfg = (
            ((config.plugins as Record<string, unknown>)
              ?.entries as Record<string, unknown>)
              ?.["openclaw-honcho"] as Record<string, unknown>
          )?.config as Record<string, unknown> | undefined;

          const savedApiKey = (existingPluginCfg?.apiKey as string) ?? "";
          const savedBaseUrl = (existingPluginCfg?.baseUrl as string) || state.cfg.baseUrl;
          const savedWorkspaceId = (existingPluginCfg?.workspaceId as string) || state.cfg.workspaceId;
          const sharedPath = sharedConfigPath();
          const signedIn = !!readGrant(readConfigFile(), HOST, LEGACY_READER);
          const hasExistingConfig = !!savedApiKey || (signedIn && isCloud(savedBaseUrl));

          console.log("\nHoncho Setup\n");
          console.log("Honcho runs alongside OpenClaw's built-in memory-core; it does not take the memory slot.\n");

          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          const ask = (q: string): Promise<string> => new Promise((resolve) => rl.question(q, resolve));

          /** Merge `patch` into plugins.entries.openclaw-honcho.config; `undefined` removes a key. */
          const writePluginConfig = (patch: Record<string, unknown>) => {
            let current: Record<string, unknown> = {};
            try { current = JSON.parse(fs.readFileSync(configPath, "utf-8")); } catch { /* use empty */ }
            if (!current.plugins) current.plugins = {};
            const pluginsSection = current.plugins as Record<string, unknown>;
            if (!pluginsSection.entries) pluginsSection.entries = {};
            const entriesSection = pluginsSection.entries as Record<string, unknown>;
            const existingEntry = (entriesSection["openclaw-honcho"] as Record<string, unknown>) ?? {};
            const pluginCfg: Record<string, unknown> = { ...((existingEntry.config as Record<string, unknown>) ?? {}) };
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined) delete pluginCfg[k];
              else pluginCfg[k] = v;
            }
            entriesSection["openclaw-honcho"] = { ...existingEntry, config: pluginCfg };
            if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
            fs.writeFileSync(configPath, JSON.stringify(current, null, 2));
          };

          try {
            let resolvedApiKey: string;
            let resolvedBaseUrl: string;
            let resolvedWorkspaceId: string;

            if (hasExistingConfig && !options.reconfigure) {
              console.log("Existing configuration found:");
              if (savedApiKey) {
                const maskedKey = savedApiKey.length > 8
                  ? savedApiKey.slice(0, 4) + "..." + savedApiKey.slice(-4)
                  : "****";
                console.log(`  API key:      ${maskedKey}`);
              } else {
                console.log(`  Signed in:    Honcho cloud (hosts.${HOST} in ${sharedPath})`);
              }
              console.log(`  Base URL:     ${savedBaseUrl}`);
              console.log(`  Workspace ID: ${savedWorkspaceId}`);
              console.log(`  Peer:         ${state.cfg.peerName}`);
              console.log('\nRun with --reconfigure to change these.\n');

              resolvedApiKey = savedApiKey || state.cfg.apiKey || "";
              resolvedBaseUrl = savedBaseUrl;
              resolvedWorkspaceId = savedWorkspaceId;
              console.log("✓ Using existing configuration\n");
            } else {
              console.log("How should OpenClaw connect to Honcho?");
              console.log("  1) Sign in to Honcho cloud in your browser (recommended)");
              console.log("  2) Paste a Honcho cloud API key (https://app.honcho.dev)");
              console.log("  3) Self-hosted Honcho");
              const choice = (await ask("Choice [1]: ")).trim() || "1";

              if (choice === "3") {
                const urlInput = await ask(`Base URL [${isCloud(savedBaseUrl) ? "http://localhost:8000" : savedBaseUrl}]: `);
                resolvedBaseUrl = urlInput.trim() || (isCloud(savedBaseUrl) ? "http://localhost:8000" : savedBaseUrl);
                const keyInput = await ask("API key (press Enter if your server has auth off): ");
                resolvedApiKey = keyInput.trim();
              } else if (choice === "2") {
                const apiKeyDefault = savedApiKey ? ` [${savedApiKey.slice(0, 4)}...${savedApiKey.slice(-4)}]` : "";
                resolvedApiKey = (await ask(`Honcho API key${apiKeyDefault}: `)).trim() || savedApiKey;
                resolvedBaseUrl = "https://api.honcho.dev";
              } else {
                const token = await deviceSignIn(console.log, sharedPath);
                if (!token) return;
                resolvedApiKey = token;
                resolvedBaseUrl = "https://api.honcho.dev";
              }

              const workspaceIdInput = await ask(`Workspace ID [${savedWorkspaceId}]: `);
              resolvedWorkspaceId = workspaceIdInput.trim() || savedWorkspaceId;

              const suggested = suggestPeerName(readConfigFile());
              if (suggested !== state.cfg.peerName) {
                console.log(`\nYour other Honcho tools call you "${suggested}". Use the same name to share one memory of you (in the same workspace).`);
              }
              const peerInput = (await ask(`Your name in Honcho [${state.cfg.peerName}]: `)).trim();

              // The OpenClaw plugin config wins over hosts.openclaw, so a signed-in
              // install keeps no key or server there.
              const signingIn = choice !== "2" && choice !== "3";
              writePluginConfig({
                apiKey: signingIn ? undefined : resolvedApiKey || undefined,
                baseUrl: isCloud(resolvedBaseUrl) ? undefined : resolvedBaseUrl,
                workspaceId: resolvedWorkspaceId,
                ...(peerInput && existingPluginCfg?.peerName !== undefined ? { peerName: peerInput } : {}),
              });
              if (peerInput && existingPluginCfg?.peerName === undefined) {
                await saveHost(sharedPath, HOST, { peerName: peerInput }, LEGACY_READER);
              }
              console.log("\n✓ Configuration saved to ~/.openclaw/openclaw.json");
            }

            // Ensure allowConversationAccess is set
            {
              let currentConfig: Record<string, unknown> = {};
              try { currentConfig = JSON.parse(fs.readFileSync(configPath, "utf-8")); } catch { /* use empty */ }
              const plugins = currentConfig.plugins as Record<string, unknown> | undefined;
              const entries = plugins?.entries as Record<string, unknown> | undefined;
              const entry = entries?.["openclaw-honcho"] as Record<string, unknown> | undefined;
              const hooks = entry?.hooks as Record<string, unknown> | undefined;
              if (hooks?.allowConversationAccess !== true) {
                if (!currentConfig.plugins) currentConfig.plugins = {};
                const p = currentConfig.plugins as Record<string, unknown>;
                if (!p.entries) p.entries = {};
                const e = p.entries as Record<string, unknown>;
                const ent = (e["openclaw-honcho"] as Record<string, unknown>) ?? {};
                const h = (ent.hooks as Record<string, unknown>) ?? {};
                h.allowConversationAccess = true;
                ent.hooks = h;
                e["openclaw-honcho"] = ent;
                fs.writeFileSync(configPath, JSON.stringify(currentConfig, null, 2));
                console.log("✓ Enabled conversation access for message capture (hooks.allowConversationAccess)");
              }
            }

            // Resolve configured agents and their workspaces from config
            let savedConfig: Record<string, unknown> = {};
            try { savedConfig = JSON.parse(fs.readFileSync(configPath, "utf-8")); } catch { /* use empty */ }

            const agentsList = Array.isArray((savedConfig?.agents as Record<string, unknown>)?.list)
              ? ((savedConfig.agents as Record<string, unknown>).list as Array<Record<string, unknown>>)
              : [];
            const hasExplicitDefault = agentsList.some((a) => a?.default === true);
            const normalizedAgents = (agentsList.length > 0 ? agentsList : [{ id: "main", default: true }])
              .map((agent, index) => {
                const agentId = ((agent?.id as string) ?? (index === 0 ? "main" : `a${index + 1}`)).toLowerCase().trim() || "main";
                return {
                  id: agentId,
                  workspace: agent?.workspace as string | undefined,
                  workspaceDir: agent?.workspaceDir as string | undefined,
                  isDefault: agent?.default === true || (index === 0 && !hasExplicitDefault),
                };
              })
              .filter((agent, index, all) => {
                const firstIndex = all.findIndex((candidate) => candidate.id === agent.id);
                if (firstIndex !== index) {
                  console.log(`  ! Duplicate normalized agent ID "${agent.id}" — skipping later entry during migration setup`);
                  return false;
                }
                return true;
              });
            const defaultAgent = normalizedAgents.find((a) => a.isDefault) ?? normalizedAgents[0];
            const defaultAgentId = ((defaultAgent?.id as string) ?? "main").toLowerCase().trim() || "main";
            const defaultAgentPeerId = `agent-${defaultAgentId}`;

            const OWNER_FILES = ["USER.md"];
            const AGENT_FILES = ["SOUL.md", "IDENTITY.md", "AGENTS.md", "TOOLS.md", "BOOTSTRAP.md", "MEMORY.md"];
            const AGENT_DIRS = ["memory", "canvas"];

            type FileEntry = { filePath: string; peer: "owner" | "agent"; peerId: string; agentId?: string };
            const detected: FileEntry[] = [];

            function hasDetected(filePath: string, peerId: string): boolean {
              return detected.some((entry) => entry.filePath === filePath && entry.peerId === peerId);
            }

            function collectDir(dirPath: string, peerType: "owner" | "agent", agentId?: string): void {
              if (!fs.existsSync(dirPath)) return;
              const dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
              const peerId = peerType === "owner" ? state.cfg.peerName : `agent-${agentId ?? defaultAgentId}`;
              for (const e of dirEntries) {
                const full = path.join(dirPath, e.name);
                if (e.isDirectory()) collectDir(full, peerType, agentId);
                else if (!hasDetected(full, peerId)) detected.push({ filePath: full, peer: peerType, peerId, agentId });
              }
            }

            const ocHome = path.join(os.homedir(), ".openclaw");
            const defaultWorkspace = ((savedConfig?.agents as Record<string, unknown>)?.defaults as Record<string, unknown>)?.workspace as string | undefined;

            function uniqueWorkspacePaths(paths: Array<string | undefined>): string[] {
              const seen = new Set<string>();
              return paths.filter((p): p is string => typeof p === "string" && p.length > 0).filter((p) => {
                const real = fs.existsSync(p) ? fs.realpathSync(p) : p;
                if (seen.has(real)) return false;
                seen.add(real);
                return true;
              });
            }

            const ownerCandidateWsPaths = uniqueWorkspacePaths([
              workspaceDir as string,
              defaultAgent?.workspace as string,
              defaultAgent?.workspaceDir as string,
              defaultWorkspace,
              path.join(ocHome, "workspace"),
              path.join(os.homedir(), ".clawdbot", "workspace"),
            ]);

            function scanWorkspace(wsDir: string, agentId?: string): void {
              // Owner files (USER.md) always route to the owner peer.
              for (const file of OWNER_FILES) {
                const p = path.join(wsDir, file);
                if (fs.existsSync(p) && !hasDetected(p, state.cfg.peerName))
                  detected.push({ filePath: p, peer: "owner", peerId: state.cfg.peerName, agentId });
              }
              // Agent files, MEMORY.md, and working dirs (memory/, canvas/)
              // are the agent's state — only collected when we know which
              // agent to assign them to. The owner-scan loop (no agentId)
              // skips these; the agent loop picks them up with the correct
              // peer. For the default agent, shared roots are included in
              // its candidate list, so nothing is missed.
              if (agentId) {
                const peerId = `agent-${agentId}`;
                for (const file of AGENT_FILES) {
                  const p = path.join(wsDir, file);
                  if (fs.existsSync(p) && !hasDetected(p, peerId))
                    detected.push({ filePath: p, peer: "agent", peerId, agentId });
                }
                for (const dir of AGENT_DIRS) {
                  collectDir(path.join(wsDir, dir), "agent", agentId);
                }
              }
            }

            const agentWorkspaceCandidates = normalizedAgents.map((agent) => ({
              agentId: agent.id,
              peerId: `agent-${agent.id}`,
              workspacePaths: uniqueWorkspacePaths([
                agent.workspace,
                agent.workspaceDir,
                agent.isDefault ? (workspaceDir as string) : undefined,
                agent.isDefault ? defaultWorkspace : undefined,
                path.join(ocHome, "agents", agent.id, "workspace"),
                agent.isDefault ? path.join(ocHome, "workspace") : undefined,
                agent.isDefault ? path.join(os.homedir(), ".clawdbot", "workspace") : undefined,
              ]),
            }));

            // Owner loop: shared/default roots — only collects USER.md (owner peer).
            // Agent loop: each agent's candidate paths — collects agent files,
            // MEMORY.md, and working dirs (memory/, canvas/) under that agent's
            // peer. The default agent's candidates include shared roots, so
            // agent state in shared workspaces routes to the default agent.
            for (const candidate of ownerCandidateWsPaths) {
              scanWorkspace(candidate);
            }
            for (const agent of agentWorkspaceCandidates) {
              for (const candidate of agent.workspacePaths) {
                scanWorkspace(candidate, agent.agentId);
              }
            }

            // Still nothing — prompt user to enter additional paths manually
            if (detected.length === 0) {
              console.log("\nNo memory files found. Searched:");
              for (const c of ownerCandidateWsPaths) console.log(`  ${c}`);
              for (const agent of agentWorkspaceCandidates) {
                for (const c of agent.workspacePaths) console.log(`  ${c} (agent: ${agent.agentId})`);
              }
              console.log('\nEnter file or directory paths to upload (one per line, empty line to finish):');
              console.log('Format: /path/to/file-or-dir [owner|agent]  (peer defaults to "owner" if omitted)\n');
              while (true) {
                const entry = await ask("> ");
                if (!entry.trim()) break;
                const parts = entry.trim().split(/\s+/);
                const lastToken = parts[parts.length - 1];
                const peerType = (lastToken === "agent" || lastToken === "owner") && parts.length > 1
                  ? (lastToken as "owner" | "agent")
                  : "owner";
                const inputPath = (lastToken === "agent" || lastToken === "owner") && parts.length > 1
                  ? entry.trim().slice(0, entry.trim().lastIndexOf(lastToken)).trimEnd()
                  : entry.trim();
                if (!fs.existsSync(inputPath)) {
                  console.log(`  ! Not found: ${inputPath}`);
                  continue;
                }
                if (fs.statSync(inputPath).isDirectory()) {
                  collectDir(inputPath, peerType, peerType === "agent" ? defaultAgentId : undefined);
                  console.log(`  + ${inputPath}/ (directory) → ${peerType === "owner" ? state.cfg.peerName : defaultAgentPeerId}`);
                } else {
                  detected.push({
                    filePath: inputPath,
                    peer: peerType,
                    peerId: peerType === "owner" ? state.cfg.peerName : defaultAgentPeerId,
                    agentId: peerType === "agent" ? defaultAgentId : undefined,
                  });
                  console.log(`  + ${inputPath} → ${peerType === "owner" ? state.cfg.peerName : defaultAgentPeerId}`);
                }
              }
            }

            if (detected.length === 0) {
              console.log("\nNo files to upload.");
              console.log("\n✓ Setup complete. Run `openclaw gateway --force` to activate.\n");
              return;
            }

            // An agent whose folder names a workspace or AI peer keeps its files there too.
            const destinationOf = (entry: Omit<FileEntry, "filePath">) => {
              const folder = state.agentFolder(entry.agentId ?? defaultAgentId);
              return {
                workspaceId: folder?.workspace ?? resolvedWorkspaceId,
                peerId: entry.peer === "agent" ? folder?.aiPeer ?? entry.peerId : entry.peerId,
                problem: folder?.problem,
              };
            };

            console.log(`\nFound ${detected.length} memory file(s):`);
            console.log(`Default agent: ${defaultAgentId} (peer: ${defaultAgentPeerId})`);
            if (normalizedAgents.length > 1) {
              console.log(`Configured agents: ${normalizedAgents.map((agent) => `${agent.id} (peer: agent-${agent.id})`).join(", ")}`);
            }
            for (const entry of detected) {
              const { filePath } = entry;
              const { peerId, workspaceId, problem } = destinationOf(entry);
              const size = fs.statSync(filePath).size;
              console.log(`  ${filePath} (${(size / 1024).toFixed(1)} KB) → ${problem ? `skipped: ${problem}` : workspaceId === resolvedWorkspaceId ? peerId : `${peerId} in workspace ${workspaceId}`}`);
            }
            console.log(`\nData destination: ${resolvedBaseUrl}`);

            const uploadConfirm = await ask("\nUpload these files to Honcho? [y/N]: ");
            if (!["y", "yes"].includes(uploadConfirm.trim().toLowerCase())) {
              console.log("\nSkipping upload.");
              console.log("\n✓ Setup complete. Run `openclaw gateway --force` to activate.\n");
              return;
            }

            // Upload files to Honcho, each to the workspace its agent's memory lives in.
            const openDestination = async (workspaceId: string) => {
              const honcho = createHonchoClient({
                apiKey: resolvedApiKey || undefined,
                baseUrl: resolvedBaseUrl,
                workspaceId,
              });
              const existingMeta = await honcho.getMetadata();
              await honcho.setMetadata({ ...existingMeta });
              const owner = await honcho.peer(state.cfg.peerName, { metadata: {} });
              const here = normalizedAgents
                .map((agent) => ({ id: agent.id, ...destinationOf({ peer: "agent", agentId: agent.id, peerId: `agent-${agent.id}` }) }))
                .filter((agent) => !agent.problem && agent.workspaceId === workspaceId);
              const agents = new Map<string, Awaited<ReturnType<typeof honcho.peer>>>();
              for (const agent of here) {
                // A peer named by a folder config may be shared, so it isn't marked as this agent's.
                const own = agent.peerId === `agent-${agent.id}`;
                agents.set(agent.id, await honcho.peer(agent.peerId, own ? { metadata: { agentId: agent.id } } : undefined));
              }
              const session = await honcho.session("migration-setup", { metadata: {} });
              await session.addPeers([owner, { observeMe: true, observeOthers: false }]);
              for (const peer of agents.values()) {
                await session.addPeers([peer, { observeMe: true, observeOthers: true }]);
              }
              // Cooldown after setup calls — the hosted platform (groudon) enforces
              // 5 req/sec per tenant; the calls above consume most of that budget.
              await new Promise((r) => setTimeout(r, 1500));
              return { owner, agents, session };
            };
            const destinations = new Map<string, Awaited<ReturnType<typeof openDestination>>>();

            const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5MB safety cap
            const UPLOAD_DELAY_MS = 400; // stay under 5 req/sec platform limit

            const manifest = loadManifest();
            let uploadCount = 0;
            let unchangedCount = 0;
            const skipped: string[] = [];
            const failed: { filePath: string; error: string }[] = [];
            const total = detected.length;

            for (let i = 0; i < detected.length; i++) {
              const { filePath, peer, agentId } = detected[i];
              const progress = `[${i + 1}/${total}]`;
              const { workspaceId, problem } = destinationOf(detected[i]);
              if (problem) {
                console.log(`  ${progress} ! Skipping (${problem}): ${filePath}`);
                skipped.push(filePath);
                continue;
              }

              const stat = await fs.promises.stat(filePath).catch(() => null);
              if (!stat?.isFile()) continue;
              if (stat.size > MAX_UPLOAD_BYTES) {
                console.log(`  ${progress} ! Skipping (larger than 5MB): ${filePath}`);
                skipped.push(filePath);
                continue;
              }
              const filename = path.basename(filePath);
              const ext = path.extname(filename).toLowerCase();
              const content_type = ext === ".json" ? "application/json" : ext === ".md" ? "text/markdown" : null;
              if (!content_type) {
                console.log(`  ${progress} ! Skipping unsupported type: ${filePath}`);
                skipped.push(filePath);
                continue;
              }

              try {
                const content = await fs.promises.readFile(filePath);
                const hash = contentHash(content);

                // Skip files already uploaded with identical content to the same destination
                const prev = manifest[filePath];
                if (prev && prev.sha256 === hash && prev.baseUrl === resolvedBaseUrl && prev.workspaceId === workspaceId) {
                  console.log(`  ${progress} ~ Unchanged: ${filePath}`);
                  unchangedCount++;
                  continue;
                }

                await new Promise((r) => setTimeout(r, UPLOAD_DELAY_MS));
                let destination = destinations.get(workspaceId);
                if (!destination) {
                  destination = await openDestination(workspaceId);
                  destinations.set(workspaceId, destination);
                }
                const targetPeer = peer === "owner" ? destination.owner : destination.agents.get(agentId ?? defaultAgentId);
                if (!targetPeer) throw new Error(`Missing Honcho peer for agent ${agentId ?? defaultAgentId}`);
                await destination.session.uploadFile({ filename, content, content_type }, targetPeer, {});
                console.log(`  ${progress} ✓ Uploaded: ${filePath}`);
                uploadCount++;

                // Record success
                manifest[filePath] = { sha256: hash, uploadedAt: new Date().toISOString(), baseUrl: resolvedBaseUrl, workspaceId };
                saveManifest(manifest);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                console.log(`  ${progress} ✗ Failed: ${filePath}`);
                failed.push({ filePath, error: msg });
              }
            }

            // Clean stale manifest entries
            for (const key of Object.keys(manifest)) {
              if (!fs.existsSync(key)) delete manifest[key];
            }
            saveManifest(manifest);

            // Summary
            console.log(`\nUpload summary:`);
            console.log(`  Uploaded:  ${uploadCount}/${total}`);
            if (unchangedCount > 0) console.log(`  Unchanged: ${unchangedCount}`);
            if (skipped.length > 0) console.log(`  Skipped:   ${skipped.length}`);
            if (failed.length > 0) {
              console.log(`  Failed:    ${failed.length}`);
              for (const f of failed) {
                console.log(`    ! ${f.filePath} — ${f.error}`);
              }
              console.log(`\nRun \`openclaw honcho setup\` again to retry failed files.`);
            }

            console.log("\n✓ Setup complete. Run `openclaw gateway --force` to activate.\n");
          } finally {
            rl.close();
          }
        });

      cmd
        .command("status")
        .description("Show Honcho connection status")
        .action(async () => {
          try {
            await state.ensureInitialized();
            const defaultId = state.resolveDefaultAgentId();

            console.log("Connected to Honcho");
            console.log(`  Workspace: ${state.cfg.workspaceId}`);
            if (!state.agentFolder(defaultId)?.problem) {
              const memory = state.forAgent({ agentId: defaultId });
              await memory.ensureInitialized();
              const defaultPeer = await memory.getAgentPeer(defaultId);
              console.log(`  Default agent: ${defaultId} → peer "${defaultPeer.id}"`);
            }
            console.log(`  Agent peers mapped: ${Object.keys(state.agentPeerMap).join(", ") || "(none)"}`);
            for (const id of configuredAgentIds(api.config, defaultId)) {
              const folder = state.agentFolder(id);
              if (!folder) continue;
              const uses = `workspace "${folder.workspace ?? state.cfg.workspaceId}"${folder.aiPeer ? `, AI peer "${folder.aiPeer}"` : ""}`;
              console.log(`  Agent ${id}: ${folder.problem ? `memory paused. ${folder.problem}` : `${uses} (${folder.path})`}`);
            }
          } catch (error) {
            console.error(`Failed to connect: ${error}`);
          }
        });

      cmd
        .command("ask <question>")
        .description("Ask Honcho about the user")
        .option("-p, --peer <id>", "Channel peer ID or Honcho peer ID to target (default: owner)")
        .option("-a, --agent <id>", "Read the workspace this agent's memory lives in (default: the default agent)")
        .action(async (question: string, options: { peer?: string; agent?: string }) => {
          try {
            const memory = state.forAgent({ agentId: options.agent });
            await memory.ensureInitialized();
            const participantPeer = await memory.getParticipantPeer(options.peer);
            // The participant's own view, as honcho_ask reads it.
            const answer = await participantPeer.chat(question);
            console.log(answer ?? "No information available.");
          } catch (error) {
            console.error(`Failed to query: ${error}`);
          }
        });

      cmd
        .command("search <query>")
        .description("Semantic search over Honcho memory")
        .option("-k, --top-k <number>", "Number of results to return", "10")
        .option("-d, --max-distance <number>", "Maximum semantic distance (0-1)", "0.5")
        .option("-p, --peer <id>", "Channel peer ID or Honcho peer ID to target (default: owner)")
        .option("-a, --agent <id>", "Read the workspace this agent's memory lives in (default: the default agent)")
        .action(async (query: string, options: { topK: string; maxDistance: string; peer?: string; agent?: string }) => {
          try {
            const memory = state.forAgent({ agentId: options.agent });
            await memory.ensureInitialized();
            const participantPeer = await memory.getParticipantPeer(options.peer);
            const representation = await participantPeer.representation({
              searchQuery: query,
              searchTopK: parseInt(options.topK, 10),
              searchMaxDistance: parseFloat(options.maxDistance),
            });

            if (!representation) {
              console.log(`No relevant memories found for: "${query}"`);
              return;
            }

            console.log(representation);
          } catch (error) {
            console.error(`Search failed: ${error}`);
          }
        });
    },
    { commands: ["honcho"] }
  );
}
