#!/usr/bin/env node
// =============================================================================
// Packs the CLI for npm. In this repository it depends on the core by path, so
// that it runs against the code next to it. A package on npm cannot: this
// copies what ships to a temporary folder, points it at the core version in
// the root package.json, and packs that. The repository's files don't change.
//
//   npm run build && npm run build:cli && node scripts/pack-cli.mjs [folder]
//   npm publish <the tarball it names> --access public
//
// To check a packed CLI, install the tarball in an empty folder and run
//   node scripts/check-cli.mjs <folder>/node_modules/@model-action-protocol/cli/bin/map.js
// =============================================================================

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages", "cli");
const CORE = "@model-action-protocol/core";

if (!existsSync(join(CLI, "dist", "index.js"))) {
  console.error("packages/cli/dist is missing. Build first: npm run build && npm run build:cli");
  process.exit(1);
}

const out = resolve(process.argv[2] ?? ".");
mkdirSync(out, { recursive: true });
const stage = mkdtempSync(join(tmpdir(), "map-pack-cli-"));
try {
  for (const name of ["bin", "dist", "README.md"]) cpSync(join(CLI, name), join(stage, name), { recursive: true });
  cpSync(join(ROOT, "LICENSE"), join(stage, "LICENSE"));
  const core = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(CLI, "package.json"), "utf8"));
  if (core.name !== CORE || !pkg.dependencies?.[CORE]) throw new Error(`expected the CLI to depend on ${CORE}, the root package`);
  pkg.dependencies[CORE] = `^${core.version}`;
  writeFileSync(join(stage, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", out], { cwd: stage, encoding: "utf8" }));
  console.log(join(out, packed.filename));
  console.log(`${packed.name} ${packed.version}, ${packed.files.length} files, on ${CORE} ^${core.version}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
