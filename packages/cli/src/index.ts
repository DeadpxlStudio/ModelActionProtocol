import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { asksForWorkstream, parseVerifyArgs } from "./args.js";
import { runVerify } from "./verify.js";
import { isV2Export, runVerifyWorkstream } from "./verify-v2.js";
import { dim, bold, cyan } from "./tty.js";

const require = createRequire(import.meta.url);
// Resolves to packages/cli/package.json at runtime — dist/index.js → ../package.json
const cliPkg = require("../package.json") as { name: string; version: string };

const HELP = `${bold("map")} ${dim("— Model Action Protocol CLI")}

${bold("Usage")}
  map verify <ledger.json>        Verify a ledger file
  map verify -                    Verify a ledger from stdin
  map verify <ledger> --json      Emit machine-readable JSON
  map verify <a.json> <b.json> … --keys <keys.json>
                                  Verify v0.2 ledgers as one workstream (draft)
  map info                        Print CLI + spec versions
  map --version                   Print CLI version
  map --help                      Print this help

${bold("Examples")}
  map verify ./agent.ledger.json
  cat ./agent.ledger.json | map verify -
  map verify ./agent.ledger.json --json | jq
  map verify hr.json finance.json payroll.json --keys keys.json

${bold("v0.2 (draft)")}
  --keys <file>        The key set you trust. Without one no signature is checked.
  --trust-embedded     Also trust the keys each ledger carries (the exporter's own claim).

${bold("Exit codes")}
  0 verified   1 tampered or broken   2 could not be read, or bad usage
  3 inconclusive (v0.2): nothing failed and something could not be checked

${bold("Web verifier")}
  ${cyan("https://verify.modelactionprotocol.org")}
`;

export async function run(argv: string[]): Promise<number> {
  const args = argv.slice(2);

  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(HELP);
    return 0;
  }

  if (args[0] === "--version" || args[0] === "-v") {
    process.stdout.write(`${cliPkg.name} ${cliPkg.version}\n`);
    return 0;
  }

  if (args[0] === "info") {
    const { MAP_VERSION, MAP_PROTOCOL } = await import("@model-action-protocol/core");
    process.stdout.write(`${cliPkg.name} ${cliPkg.version}\n`);
    process.stdout.write(`spec: ${MAP_PROTOCOL} ${MAP_VERSION}\n`);
    const { MAP_V2_VERSION } = await import("@model-action-protocol/core/v2");
    process.stdout.write(`draft: ${MAP_PROTOCOL} ${MAP_V2_VERSION}\n`);
    return 0;
  }

  const command = args[0];

  if (command === "verify") {
    const parsed = parseVerifyArgs(args.slice(1));
    if (!parsed.ok) {
      process.stderr.write(`error: ${parsed.error}\n\n`);
      process.stdout.write(HELP);
      return 2;
    }
    const { paths, json, keys, trustEmbedded } = parsed.args;
    // One v0.1 ledger goes the way it always has. Several ledgers, anything
    // said about keys, or a file that is a v0.2 export, is a workstream.
    if (!asksForWorkstream(parsed.args) && (paths[0] === "-" || !holdsV2Export(paths[0]))) {
      return runVerify(paths[0], { json });
    }
    if (paths[0] === "-") {
      process.stderr.write("error: v0.2 ledgers are read from files, not from stdin\n");
      return 2;
    }
    return runVerifyWorkstream(paths, { json, keys, trustEmbedded });
  }

  process.stderr.write(`error: unknown command "${command}"\n\n`);
  process.stdout.write(HELP);
  return 2;
}

/** Whether the file at `path` is a v0.2 export. A file that cannot be read is left for `runVerify` to report. */
function holdsV2Export(path: string): boolean {
  try {
    return isV2Export(JSON.parse(readFileSync(path, "utf-8")));
  } catch {
    return false;
  }
}
