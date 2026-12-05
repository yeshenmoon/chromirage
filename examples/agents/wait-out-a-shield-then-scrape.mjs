// Recipe: open a shielded page, wait out the shield once, then scrape text.
// Run: node examples/agents/wait-out-a-shield-then-scrape.mjs https://example.com/
// `settle` reuses shield-wait.js. It is a no-op when open() already said challenge.kind === "ok".
import { createAgentSession } from "../../packages/standard-chromium-local/agent.js";

const url = process.argv[2] || "https://example.com/";
const session = createAgentSession();

try {
  const opened = await session.open(url);
  console.log(JSON.stringify(opened));
  if (!opened.ok) process.exitCode = 1;

  if (opened.ok && opened.challenge.kind !== "ok") {
    // Returns {ok, vendor, passed, waitedMs, reason}; "hard-block" in reason means stop trying.
    const settled = await session.settle({ target: opened.vendor, timeoutMs: 25_000 });
    console.log(JSON.stringify(settled));
    if (!settled.ok || !settled.passed) {
      console.error(`shield ${opened.vendor} did not pass (${settled.reason}); scraping anyway`);
    }
    // The page may have re-rendered; refs from before are stale by design.
    console.log(JSON.stringify(await session.snapshot()));
  }

  console.log(JSON.stringify(await session.text()));
} finally {
  await session.close();
}
