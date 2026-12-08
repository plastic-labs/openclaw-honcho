import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A fresh home per test file: plugin state reads and migrates ~/.honcho/config.json
// at startup, and the peers file lives under ~/.honcho too. Tests that need a
// config file write one under this HOME, or point HONCHO_CONFIG_PATH elsewhere.
const home = mkdtempSync(join(tmpdir(), "openclaw-honcho-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
delete process.env.HONCHO_CONFIG_PATH;
process.env.OPENCLAW_HONCHO_PEERS_FILE ??= join(home, ".honcho", "openclaw-peers.json");
for (const key of Object.keys(process.env)) {
  if (key.startsWith("HONCHO_") && key !== "HONCHO_CONFIG_PATH") delete process.env[key];
}
