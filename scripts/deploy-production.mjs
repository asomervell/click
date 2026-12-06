#!/usr/bin/env node
/**
 * Deploy Click to clickmcp.com with the human-guide service binding.
 * A plain `npm run deploy` (default wrangler.jsonc) has no GUIDE binding, so it
 * succeeds on an account that does not have the click-guide worker. This script
 * writes a temporary config that is the default plus that binding, then deploys
 * the same worker name, routes, and other bindings. Run after click-guide is deployed.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "wrangler.jsonc"), "utf8");
const config = JSON.parse(source.replace(/\/\/[^\n]*/g, "").replace(/,(\s*[}\]])/g, "$1"));
if (config.services?.some((item) => item.binding === "GUIDE")) {
  throw new Error("wrangler.jsonc already has a GUIDE binding; deploy-production should add it, not duplicate it.");
}
config.services = [{ binding: "GUIDE", service: "click-guide" }];

// Paths in wrangler.jsonc are relative to the config file, so resolve them
// against the repo root before writing this generated config elsewhere.
const resolve = (value) => value && !value.startsWith("/") ? join(root, value) : value;
if (config.main) config.main = resolve(config.main);
if (config.assets?.directory) config.assets.directory = resolve(config.assets.directory);

const outDir = join(root, ".wrangler");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, "production.jsonc");
writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);

const wrangler = join(root, "node_modules", ".bin", "wrangler");
const result = spawnSync(
  wrangler,
  ["deploy", "dist/worker/index.js", "--no-bundle", "--config", out, ...process.argv.slice(2)],
  { stdio: "inherit", cwd: root },
);
process.exit(result.status ?? 1);
