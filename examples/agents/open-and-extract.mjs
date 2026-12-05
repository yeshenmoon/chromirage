// Recipe: open a URL, print a capped snapshot, then read the page text.
// Run: node examples/agents/open-and-extract.mjs https://example.com/
// Template note: the import is relative so it runs from a checkout; swap it for
// "standard-chromium-local/agent" after `npm install`.
import { createAgentSession } from "../../packages/standard-chromium-local/agent.js";

const url = process.argv[2] || "https://example.com/";
const session = createAgentSession(); // headless: true

try {
  const opened = await session.open(url);
  console.log(JSON.stringify(opened));
  if (!opened.ok) process.exitCode = 1;

  const tree = await session.snapshot();
  console.log(JSON.stringify(tree));
  if (tree.ok && tree.truncated) console.error("note: snapshot was truncated; re-run after narrowing");

  const body = await session.text();
  console.log(JSON.stringify(body));

  // A ref is reusable only until the next navigation. Read it, then act immediately.
  const link = tree.ok ? tree.nodes.find(node => node.role === "link") : null;
  if (link) {
    console.log(JSON.stringify(await session.attr(link.ref, "href")));
  }
} finally {
  await session.close();
}
