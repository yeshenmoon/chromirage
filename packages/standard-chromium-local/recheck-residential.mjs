// One-off: re-test the newly failing targets through the residential exit so the blocked entries can say
// honestly whether the other egress changes anything. Not part of the shipped package.
import { launchContext } from "./index.js";
import { BENCHMARK_TARGETS } from "./benchmark-targets.js";
import { runBenchmark } from "./benchmark.js";

const ids = ["cf-sneakernews", "ks-ticketmaster", "ks-footlocker", "dd-etsy", "ak-staples", "px-fiverr"];
const targets = BENCHMARK_TARGETS.filter(target => ids.includes(target.id));
const proxy = "socks5h://127.0.0.1:17001";

const createPage = async () => {
  const context = await launchContext({ headless: true, stealth: true, fingerprint: true, proxy });
  return context.newPage();
};
const closePage = async page => {
  try {
    await page.context().close();
  } catch {
    /* gone */
  }
};

const snapshot = await runBenchmark({
  targets,
  createPage,
  closePage,
  rounds: 1,
  settleMs: 12_000,
  autoSettle: true,
  mode: "sdk",
  egress: proxy,
  betweenAttemptsMs: 1_500,
  onResult: ({ target, record }) =>
    console.log(`${target.id} passed=${record.passed} kind=${record.kind} status=${record.observable.status} err=${(record.observable.navigationError || "").slice(0, 80)}`),
});

for (const target of snapshot.targets) {
  console.log(JSON.stringify({ id: target.id, passes: target.passes, attempts: target.attempts.map(a => ({ kind: a.kind, status: a.observable.status, err: a.observable.navigationError })) }));
}
