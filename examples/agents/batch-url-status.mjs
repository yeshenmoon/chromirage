// Recipe: one headless session, many URLs; print status and shield vendor per URL.
// Run: node examples/agents/batch-url-status.mjs https://example.com/ https://httpbin.org/status/404
// The session has one page: open() navigates it. Refs never survive between URLs.
import { createAgentSession } from "../../packages/standard-chromium-local/agent.js";

const urls = process.argv.slice(2);
if (!urls.length) {
  console.error("usage: node batch-url-status.mjs URL [URL ...]");
  process.exitCode = 2;
} else {
  const session = createAgentSession();
  try {
    for (const url of urls) {
      const result = await session.open(url);
      console.log(
        JSON.stringify({
          url,
          ok: result.ok,
          status: result.status ?? null,
          vendor: result.vendor ?? null,
          kind: result.challenge?.kind ?? null,
          error: result.error,
        })
      );
    }
  } finally {
    await session.close();
  }
}
