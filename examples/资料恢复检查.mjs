import { fileURLToPath } from "node:url";
process.env.PLAYWRIGHT_BROWSERS_PATH ||= fileURLToPath(
  new URL("../Local Chromium.app/Contents/Resources/browsers/", import.meta.url)
);
const { checkProfiles } = await import("./check-profiles.mjs");
console.log(JSON.stringify(await checkProfiles()));
