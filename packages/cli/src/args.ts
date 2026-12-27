// =============================================================================
// What `map verify` was asked to do. Kept apart from the command so that it
// can be tested without a built copy of the core.
// =============================================================================

export interface VerifyArgs {
  /** Ledger files, in the order given. A lone "-" is stdin. */
  paths: string[];
  json: boolean;
  /** `--keys <file>`: the key set the caller trusts (v0.2). */
  keys?: string;
  /** `--trust-embedded`: also trust the keys each export carries (v0.2). */
  trustEmbedded: boolean;
}

export type ParsedVerifyArgs = { ok: true; args: VerifyArgs } | { ok: false; error: string };

export function parseVerifyArgs(argv: string[]): ParsedVerifyArgs {
  const args: VerifyArgs = { paths: [], json: false, trustEmbedded: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      args.paths.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--trust-embedded") {
      args.trustEmbedded = true;
    } else if (arg === "--keys" || arg.startsWith("--keys=")) {
      const value = arg === "--keys" ? argv[++i] : arg.slice("--keys=".length);
      if (value === undefined || value === "" || (arg === "--keys" && value.startsWith("--"))) {
        return { ok: false, error: "`--keys` needs the path of a key set file" };
      }
      if (args.keys !== undefined) return { ok: false, error: "`--keys` was given twice; put the keys in one file" };
      args.keys = value;
    } else if (arg.startsWith("--")) {
      return { ok: false, error: `unknown option "${arg}"` };
    } else {
      args.paths.push(arg);
    }
  }
  if (args.paths.length === 0) return { ok: false, error: "`map verify` requires a path, or `-` for stdin" };
  if (args.paths.length > 1 && args.paths.includes("-")) {
    return { ok: false, error: "`-` (stdin) stands for one ledger and cannot be mixed with files" };
  }
  return { ok: true, args };
}

/**
 * True when the request is for a v0.2 workstream and not one v0.1 ledger:
 * several ledgers, or anything said about keys. One file with neither is
 * decided by what the file holds.
 */
export function asksForWorkstream(args: VerifyArgs): boolean {
  return args.paths.length > 1 || args.keys !== undefined || args.trustEmbedded;
}
