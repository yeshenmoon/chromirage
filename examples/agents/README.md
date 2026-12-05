# Agent recipes

Small templates a model can copy. Every one:

- uses `createAgentSession()` with the default `headless: true`;
- closes the session in `finally`;
- prints one JSON object per step, so the output is machine-readable;
- assumes no GUI and no installer.

| Recipe | Command |
| --- | --- |
| Open and extract | `node examples/agents/open-and-extract.mjs https://example.com/` |
| Fill a form and submit | `node examples/agents/fill-a-form-and-submit.mjs https://httpbin.org/forms/post` |
| Wait out a shield, then scrape | `node examples/agents/wait-out-a-shield-then-scrape.mjs https://example.com/` |
| Take a screenshot | `node examples/agents/take-a-screenshot.mjs https://example.com/` |
| Batch URL status | `node examples/agents/batch-url-status.mjs https://example.com/ https://httpbin.org/status/404` |

The imports are relative so the files run from a checkout. In an installed project replace the import
with `import { createAgentSession } from "standard-chromium-local/agent";`.

Prerequisites: `node --version` ≥ 22.12, Playwright Chromium installed
(`npx playwright install --no-shell chromium`). `eval()` stays disabled unless `LC_ALLOW_EVAL=1`.
See [`../../docs/AGENT.md`](../../docs/AGENT.md) for the full schema.
