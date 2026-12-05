// Recipe: find the first textbox and submit button, fill the field, click submit.
// Run: node examples/agents/fill-a-form-and-submit.mjs https://httpbin.org/forms/post
import { createAgentSession } from "../../packages/standard-chromium-local/agent.js";

const url = process.argv[2] || "https://httpbin.org/forms/post";
const session = createAgentSession();

try {
  const opened = await session.open(url);
  console.log(JSON.stringify(opened));
  if (!opened.ok) {
    process.exitCode = 1;
  } else {
    const tree = await session.snapshot();
    const textbox = tree.ok ? tree.nodes.find(node => node.role === "textbox") : null;
    const submit = tree.ok
      ? tree.nodes.find(node => node.role === "button" && /submit|send|order/i.test(node.name))
      : null;

    if (textbox) console.log(JSON.stringify(await session.fill(textbox.ref, "agent test value")));
    if (submit) {
      const clicked = await session.click(submit.ref);
      console.log(JSON.stringify(clicked));
      // A click may navigate. Anything before that is stale now, so re-snapshot before reading.
      console.log(JSON.stringify(await session.snapshot()));
      console.log(JSON.stringify(await session.text()));
    } else {
      console.log(JSON.stringify({ ok: false, error: "NO_SUBMIT", hint: "Snapshot did not show a submit button." }));
    }
  }
} finally {
  await session.close();
}
