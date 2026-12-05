// `lc bench` deliberately does not reimplement the benchmark: it forwards to benchmark-cli.mjs.
// In the npm/dev channel that is a child `node` process; inside a single executable (no Node to
// spawn) the same module is imported and called in-process.

import { CliError } from "./errors.js";

export function benchArgsFrom(argv) {
  // Keep the exact benchmark argv (including --help) so its own parser remains the source of truth.
  return [...argv];
}

export async function runBench({ argv, deps }) {
  const args = benchArgsFrom(argv);

  if (!deps.isSea) {
    const cliPath = deps.benchCliPath();
    if (!deps.existsSync(cliPath)) {
      throw new CliError(`benchmark CLI not found at ${cliPath}.`, {
        code: "LC_BENCH_MISSING",
        fix: "lc bench is available in the source checkout and the npm package; reinstall standard-chromium-local.",
      });
    }
    const result = await deps.spawnInherit(deps.nodeExecutable, [cliPath, ...args], { env: deps.env });
    return result.code;
  }

  const benchmark = await deps.loadBench();
  const code = await benchmark.main(args);
  return typeof code === "number" ? code : process.exitCode || 0;
}
