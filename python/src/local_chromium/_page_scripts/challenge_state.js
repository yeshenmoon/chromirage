function challengeStateProbe() {
  const pick = value => (typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null);
  const doc = typeof document !== "undefined" ? document : null;
  const query = selector => {
    if (!doc) return null;
    try {
      return doc.querySelector(selector);
    } catch (error) {
      return null;
    }
  };
  const textOf = element => {
    if (!element || typeof element.textContent !== "string") return null;
    const text = element.textContent.replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 200) : null;
  };
  const opt = typeof window !== "undefined" && window._cf_chl_opt ? window._cf_chl_opt : null;
  const interactiveSelectors = [
    "#challenge-stage input[type='checkbox']",
    ".cb-lb input[type='checkbox']",
    ".cf-turnstile input[type='checkbox']",
    "#turnstile-wrapper input[type='checkbox']",
    "label.cb-lb",
  ];
  let checkbox = null;
  for (const selector of interactiveSelectors) {
    const element = query(selector);
    if (!element) continue;
    let box = null;
    try {
      const rect = element.getBoundingClientRect();
      box = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    } catch (error) {
      box = null;
    }
    if (box && box.width >= 4 && box.height >= 4) {
      checkbox = { selector, box };
      break;
    }
  }
  let tokenLength = 0;
  try {
    const input = query("[name='cf-turnstile-response']");
    tokenLength = input && typeof input.value === "string" ? input.value.length : 0;
  } catch (error) {
    tokenLength = 0;
  }
  let scriptLoaded = false;
  try {
    scriptLoaded = Array.from((doc && doc.scripts) || []).some(script =>
      /cdn-cgi\/challenge-platform|challenges\.cloudflare\.com/.test(String(script.src || ""))
    );
  } catch (error) {
    scriptLoaded = false;
  }
  // The Turnstile widget renders inside a cross-origin iframe, so its DOM cannot be read from here.
  // What can be observed is whether that frame exists at all and how large it is. A frame that is
  // attached but zero-sized, or absent while the challenge script has loaded, means the widget never
  // mounted — the challenge cannot finish however long the caller waits, and the exit is being
  // challenged without ever being offered a control. That is a property of the exit, not of the page.
  let turnstileFrame = null;
  try {
    const frames = Array.from((doc && doc.querySelectorAll("iframe")) || []);
    for (const frame of frames) {
      const src = String(frame.getAttribute("src") || frame.src || "");
      if (!/challenges\.cloudflare\.com|challenge-platform/.test(src)) continue;
      let box = null;
      try {
        const rect = frame.getBoundingClientRect();
        box = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
      } catch (error) {
        box = null;
      }
      turnstileFrame = { src: src.slice(0, 200), box };
      break;
    }
  } catch (error) {
    turnstileFrame = null;
  }
  // A frame is "mounted" only when it has a usable box; a detached or zero-sized frame cannot host a
  // control the visitor could ever click.
  const turnstileMounted = Boolean(turnstileFrame && turnstileFrame.box && turnstileFrame.box.width >= 4 && turnstileFrame.box.height >= 4);
  const stageText =
    textOf(query("#challenge-stage")) ||
    textOf(query("#challenge-body-text")) ||
    textOf(query(".cb-c")) ||
    null;
  return {
    href: typeof location !== "undefined" ? String(location.href) : "",
    title: doc && doc.title ? String(doc.title).slice(0, 200) : "",
    readyState: doc ? String(doc.readyState) : "",
    visibility: doc && doc.visibilityState ? String(doc.visibilityState) : null,
    focused: doc && typeof doc.hasFocus === "function" ? doc.hasFocus() : null,
    hasChallengeOpt: Boolean(opt && Object.keys(opt).length),
    cType: opt ? pick(opt.cType) : null,
    cvId: opt ? pick(opt.cvId) : null,
    cRay: opt ? pick(opt.cRay) : null,
    cNounce: opt ? pick(opt.cNounce) : null,
    cITime: opt ? pick(opt.cITime) : null,
    cZone: opt ? pick(opt.cZone) : null,
    chlApiWidgetId: opt ? pick(opt.chlApiWidgetId) : null,
    stageText,
    running: Boolean(query("#challenge-running")),
    success: Boolean(query("#challenge-success")),
    checkbox,
    interactive: Boolean(checkbox),
    turnstileTokenLength: tokenLength,
    challengeScriptLoaded: scriptLoaded,
    turnstileFrame,
    turnstileMounted,
  };
}