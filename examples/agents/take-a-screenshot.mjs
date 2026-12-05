// Recipe: write a PNG and print its path. Images are never returned inline.
// Run: node examples/agents/take-a-screenshot.mjs https://example.com/
import { createAgentSession } from "../../packages/standard-chromium-local/agent.js";

const url = process.argv[2] || "https://example.com/";
const session = createAgentSession();

try {
  const opened = await session.open(url);
  console.log(JSON.stringify(opened));
  if (!opened.ok) process.exitCode = 1;

  const shot = await session.screenshot({ fullPage: true });
  console.log(JSON.stringify(shot)); // {ok:true, path:"/tmp/lc-agent-.../shot-....png"}
} finally {
  await session.close();
}
