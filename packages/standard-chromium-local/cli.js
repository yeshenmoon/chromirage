#!/usr/bin/env node
// Bin entry for `lc` / `chromium-local`. Kept deliberately tiny: everything lives in cli/ so it
// can be tested with injected dependencies and bundled for Node SEA.

import { createDeps } from "./cli/deps.js";
import { run } from "./cli/index.js";

run(process.argv.slice(2), createDeps())
  .then(code => {
    process.exitCode = code;
  })
  .catch(error => {
    process.stderr.write(`lc: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
