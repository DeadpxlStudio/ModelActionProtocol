#!/usr/bin/env node
import { run } from "../dist/index.js";

// A reader that stops early (`map verify … --json | head -c 100`) closes the
// pipe. That is not a failure of the check, and it must not change the exit
// code or print a stack trace.
process.stdout.on("error", (error) => {
  if (error && error.code === "EPIPE") return;
  process.exitCode = 2;
  process.stderr.write(`map: could not write the report: ${(error && error.message) || String(error)}\n`);
});
process.stderr.on("error", () => {});

// The exit code is set, not forced. process.exit() does not wait for output
// that is still queued, and a report can be larger than the pipe it goes to:
// forcing the exit cut such a report off in the middle.
run(process.argv).then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (err) => {
    process.stderr.write(`map: ${(err && err.stack) || String(err)}\n`);
    process.exitCode = 2;
  }
);
