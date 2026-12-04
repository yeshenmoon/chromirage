// Fingerprint snapshot collection and cross-field consistency assertions.
//
// One page-side reader collects everything a detector can observe; one pure function decides whether
// the values agree with each other (User-Agent <-> navigator.platform <-> userAgentData <-> WebGL <->
// Intl locale/timezone <-> screen chain <-> permission surfaces <-> speech voices) and whether the
// patch-integrity surfaces look native. Used by linux/fingerprint-check.mjs, linux/network-doctor.mjs
// and the test suite, so the doctor report and the assertions never drift apart.

const HEADLESS_UA_TOKEN = /HeadlessChrome/i;

const HOST_BY_PLATFORM = Object.freeze({
  MacIntel: "darwin",
  "Macintosh": "darwin",
  Win32: "win32",
  Win64: "win32",
  "Linux x86_64": "linux",
  "Linux armv8l": "linux",
  "Linux aarch64": "linux",
});

const HOST_BY_UA_CH_PLATFORM = Object.freeze({
  macOS: "darwin",
  Windows: "win32",
  Linux: "linux",
  Android: "android",
  ChromeOS: "linux",
});

// Language region -> time zones that region actually uses (for cross-field interlock checks).
export const REGION_TIMEZONES = Object.freeze({
  JP: ["Asia/Tokyo"],
  CN: ["Asia/Shanghai", "Asia/Urumqi"],
  TW: ["Asia/Taipei"],
  HK: ["Asia/Hong_Kong"],
  KR: ["Asia/Seoul"],
  SG: ["Asia/Singapore"],
  IN: ["Asia/Kolkata", "Asia/Calcutta"],
  DE: ["Europe/Berlin"],
  AT: ["Europe/Vienna"],
  CH: ["Europe/Zurich"],
  FR: ["Europe/Paris"],
  NL: ["Europe/Amsterdam"],
  ES: ["Europe/Madrid"],
  IT: ["Europe/Rome"],
  SE: ["Europe/Stockholm"],
  GB: ["Europe/London"],
  IE: ["Europe/Dublin"],
  US: ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Phoenix", "America/Anchorage", "Pacific/Honolulu"],
  CA: ["America/Toronto", "America/Vancouver", "America/Edmonton", "America/Winnipeg", "America/Halifax"],
  MX: ["America/Mexico_City", "America/Tijuana", "America/Monterrey"],
  BR: ["America/Sao_Paulo", "America/Bahia", "America/Fortaleza"],
  AU: ["Australia/Sydney", "Australia/Melbourne", "Australia/Brisbane", "Australia/Perth", "Australia/Adelaide"],
  NZ: ["Pacific/Auckland"],
  ZA: ["Africa/Johannesburg"],
  RU: ["Europe/Moscow", "Asia/Novosibirsk", "Asia/Yekaterinburg"],
  TR: ["Europe/Istanbul"],
  AE: ["Asia/Dubai"],
  IL: ["Asia/Jerusalem"],
});

export function primarySubtag(tag) {
  return typeof tag === "string" ? tag.trim().split(/[-_]/)[0].toLowerCase() : "";
}

export function regionSubtag(tag) {
  if (typeof tag !== "string") return "";
  const parts = tag.trim().split(/[-_]/);
  if (parts.length < 2) return "";
  if (/^[A-Za-z]{2}$/.test(parts[1])) return parts[1].toUpperCase();
  if (parts.length >= 3 && /^[A-Za-z]{4}$/.test(parts[1]) && /^[A-Za-z]{2}$/.test(parts[2])) {
    return parts[2].toUpperCase();
  }
  return "";
}

/** Page-side reader. Read-only: it assigns nothing on the browser objects it inspects. */
async function collectSnapshot(options) {
  const settings = typeof options === "string" || options === null || options === undefined ? { timezone: options } : options;
  const expectedTimezone = settings.timezone ?? null;
  const probeFonts = Array.isArray(settings.probeFonts) ? settings.probeFonts : [];
  const probeCapture = settings.capture === true;
  const out = {};
  const read = (key, fn) => {
    try {
      out[key] = fn();
    } catch (error) {
      out[key] = { error: String(error && error.message ? error.message : error) };
    }
  };
  const hashString = value => {
    let hash = 2166136261;
    const text = String(value);
    for (let index = 0; index < text.length; index++) {
      hash = Math.imul(hash ^ text.charCodeAt(index), 16777619) >>> 0;
    }
    return ("00000000" + hash.toString(16)).slice(-8);
  };
  // Canvas/audio noise changes only a handful of bytes, so every byte must be hashed for the hash to
  // notice the difference between two profiles.
  const hashBytes = bytes => {
    let hash = 2166136261;
    for (let index = 0; index < bytes.length; index++) {
      hash = Math.imul(hash ^ bytes[index], 16777619) >>> 0;
    }
    return ("00000000" + hash.toString(16)).slice(-8);
  };
  const sourceOf = fn => {
    try {
      return String(Function.prototype.toString.call(fn));
    } catch (error) {
      return "error:" + (error && error.message ? error.message : error);
    }
  };
  const descriptorOf = (target, prop) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, prop);
    if (!descriptor) return null;
    return {
      kind: descriptor.get || descriptor.set ? "accessor" : "data",
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable,
      writable: descriptor.writable,
      getterSource: descriptor.get ? sourceOf(descriptor.get) : null,
      hasSetter: Boolean(descriptor.set),
    };
  };

  read("navigator.webdriver", () => navigator.webdriver);
  read("navigator.userAgent", () => navigator.userAgent);
  read("navigator.platform", () => navigator.platform);
  read("navigator.language", () => navigator.language);
  read("navigator.languages", () => Array.from(navigator.languages || []));
  read("navigator.hardwareConcurrency", () => (typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null));
  read("navigator.deviceMemory", () => (typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null));
  read("navigator.plugins.length", () => navigator.plugins.length);
  read("navigator.mimeTypes.length", () => navigator.mimeTypes.length);
  read("window.chrome", () => {
    const present = typeof window.chrome !== "undefined" && window.chrome !== null;
    return { present, keys: present ? Object.keys(window.chrome).sort() : [] };
  });
  read("chrome.runtime", () => {
    const present = typeof window.chrome !== "undefined" && window.chrome !== null && typeof window.chrome.runtime !== "undefined";
    return {
      present,
      type: present ? typeof window.chrome.runtime : "undefined",
      keys: present && window.chrome.runtime ? Object.keys(window.chrome.runtime).sort() : [],
      sendMessageSource: present && window.chrome.runtime ? sourceOf(window.chrome.runtime.sendMessage) : null,
    };
  });
  read("Intl.timeZone", () => Intl.DateTimeFormat().resolvedOptions().timeZone);
  read("Intl.locale", () => Intl.DateTimeFormat().resolvedOptions().locale);
  read("Intl.timeZone.expectedCanonical", () =>
    expectedTimezone ? new Intl.DateTimeFormat("en", { timeZone: expectedTimezone }).resolvedOptions().timeZone : null
  );
  read("Intl.offsetMinutes", () => -new Date().getTimezoneOffset());
  read("screen.width", () => screen.width);
  read("screen.height", () => screen.height);
  read("screen.availWidth", () => screen.availWidth);
  read("screen.availHeight", () => screen.availHeight);
  read("screen.colorDepth", () => screen.colorDepth);
  read("screen.pixelDepth", () => (typeof screen.pixelDepth === "number" ? screen.pixelDepth : null));
  read("window.devicePixelRatio", () => window.devicePixelRatio);
  read("window.innerWidth", () => window.innerWidth);
  read("window.innerHeight", () => window.innerHeight);
  read("webgl", () => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return { available: false, vendor: null, renderer: null };
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      available: true,
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null,
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null,
    };
  });
  read("userAgentData", () => {
    if (!navigator.userAgentData) return { present: false };
    return {
      present: true,
      platform: navigator.userAgentData.platform,
      mobile: navigator.userAgentData.mobile,
      brands: (navigator.userAgentData.brands || []).map(entry => ({ brand: entry.brand, version: entry.version })),
    };
  });
  read("speechSynthesis.voices", () => (typeof speechSynthesis === "undefined" ? null : speechSynthesis.getVoices().length));
  read("speechSynthesis.firstVoice", () => {
    if (typeof speechSynthesis === "undefined") return null;
    const voice = speechSynthesis.getVoices()[0];
    return voice
      ? { name: voice.name, lang: voice.lang, voiceURI: voice.voiceURI, localService: voice.localService, default: voice.default }
      : null;
  });

  let queryState = null;
  let queryError = null;
  try {
    queryState = (await navigator.permissions.query({ name: "notifications" })).state;
  } catch (error) {
    queryError = String(error && error.message ? error.message : error);
  }
  let notificationPermission = null;
  try {
    notificationPermission = typeof Notification === "undefined" ? null : Notification.permission;
  } catch (error) {
    queryError = queryError || String(error && error.message ? error.message : error);
  }
  out["permissions.notifications"] = { notificationPermission, queryState, error: queryError };

  // ---- plugin identity / prototype chain
  read("plugins.instanceofPluginArray", () => navigator.plugins instanceof PluginArray);
  read("mimeTypes.instanceofMimeTypeArray", () => navigator.mimeTypes instanceof MimeTypeArray);
  read("plugins.toStringTag", () => Object.prototype.toString.call(navigator.plugins));
  read("plugins.first", () => {
    const plugin = navigator.plugins[0];
    if (!plugin) return null;
    return {
      name: plugin.name,
      filename: plugin.filename,
      description: plugin.description,
      length: plugin.length,
      ownKeys: Object.keys(plugin),
      namedItemSelf: navigator.plugins.namedItem("PDF Viewer") === plugin,
    };
  });
  read("mimeTypes.first", () => {
    const mime = navigator.mimeTypes[0];
    if (!mime) return null;
    return {
      type: mime.type,
      suffixes: mime.suffixes,
      description: mime.description,
      enabledPluginName: mime.enabledPlugin ? mime.enabledPlugin.name : null,
      sameAsFirstPlugin: mime.enabledPlugin === navigator.plugins[0],
    };
  });

  // ---- patch integrity surfaces
  read("integrity.webdriver", () => descriptorOf(Navigator.prototype, "webdriver"));
  read("integrity.plugins", () => descriptorOf(Navigator.prototype, "plugins"));
  read("integrity.functionToString", () => descriptorOf(Function.prototype, "toString"));
  read("integrity.functionToString.source", () => sourceOf(Function.prototype.toString));
  read("integrity.canvas.toDataURL", () => sourceOf(HTMLCanvasElement.prototype.toDataURL));
  read("integrity.canvas.getImageData", () => sourceOf(CanvasRenderingContext2D.prototype.getImageData));
  read("integrity.canvas.measureText", () => sourceOf(CanvasRenderingContext2D.prototype.measureText));
  read("integrity.speech.getVoices", () => sourceOf(SpeechSynthesis.prototype.getVoices));
  read("integrity.permissions.query", () => sourceOf(Permissions.prototype.query));
  read("integrity.rtc.createOffer", () => sourceOf(RTCPeerConnection.prototype.createOffer));
  read("integrity.notification.permission", () => {
    if (typeof Notification === "undefined") return null;
    return descriptorOf(Notification, "permission");
  });

  // ---- determinism probes (same drawing rendered twice must hash the same)
  const draw = () => {
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 80;
    const context = canvas.getContext("2d");
    context.textBaseline = "top";
    context.font = "14px Arial";
    context.fillStyle = "#f60";
    context.fillRect(0, 0, 120, 40);
    context.fillStyle = "#069";
    context.fillText("Local Chromium", 4, 12);
    context.fillStyle = "rgba(102,204,0,0.7)";
    context.fillText("fingerprint", 4, 30);
    return { canvas, context };
  };
  read("canvas.first", () => {
    const { canvas, context } = draw();
    return { dataURL: hashString(canvas.toDataURL()), imageData: hashBytes(context.getImageData(0, 0, 240, 80).data) };
  });
  read("canvas.second", () => {
    const { canvas, context } = draw();
    return { dataURL: hashString(canvas.toDataURL()), imageData: hashBytes(context.getImageData(0, 0, 240, 80).data) };
  });
  read("canvas.sameObject.twice", () => {
    const { canvas, context } = draw();
    // The first read after drawing makes Chromium flush/rasterise the canvas, so warm up once, then
    // compare like with like: two reads back to back, then two encodes back to back.
    context.getImageData(0, 0, 240, 80);
    const imageA = hashBytes(context.getImageData(0, 0, 240, 80).data);
    const imageB = hashBytes(context.getImageData(0, 0, 240, 80).data);
    const urlA = hashString(canvas.toDataURL());
    const urlB = hashString(canvas.toDataURL());
    return { sameDataURL: urlA === urlB, sameImageData: imageA === imageB };
  });

  if (typeof OfflineAudioContext === "function") {
    const render = async () => {
      const context = new OfflineAudioContext(1, 4410, 44100);
      const oscillator = context.createOscillator();
      oscillator.type = "triangle";
      oscillator.frequency.value = 10000;
      oscillator.connect(context.destination);
      oscillator.start(0);
      const buffer = await context.startRendering();
      const data = buffer.getChannelData(0);
      const bytes = new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, 4410 * 4));
      return hashBytes(bytes);
    };
    try {
      out["audio.first"] = await render();
      out["audio.second"] = await render();
    } catch (error) {
      out["audio.error"] = String(error && error.message ? error.message : error);
    }
  } else {
    out["audio.first"] = null;
    out["audio.second"] = null;
  }

  // ---- headless-only surfaces (the ones a shell build gets wrong)
  read("navigator.pdfViewerEnabled", () => (typeof navigator.pdfViewerEnabled === "boolean" ? navigator.pdfViewerEnabled : null));
  read("window.frame", () => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
  }));
  read("screen.edges", () => ({ availLeft: screen.availLeft, availTop: screen.availTop }));
  read("navigator.connection", () => {
    const connection = navigator.connection;
    if (!connection) return { present: false };
    return { present: true, effectiveType: connection.effectiveType, rtt: connection.rtt, downlink: connection.downlink };
  });
  read("navigator.battery", () => {
    if (typeof navigator.getBattery !== "function") return { available: false };
    return { available: true };
  });
  read("performance.memory", () =>
    performance.memory ? { present: true, jsHeapSizeLimit: performance.memory.jsHeapSizeLimit } : { present: false }
  );
  read("navigator.mediaDevices", () => (navigator.mediaDevices ? { available: true } : { available: false }));
  read("window.isSecureContext", () => window.isSecureContext === true);
  read("artifacts", () => {
    const names = [
      "callPhantom",
      "_phantom",
      "__nightmare",
      "__selenium_unwrapped",
      "__webdriver_evaluate",
      "__driver_evaluate",
      "__fxdriver_evaluate",
      "_Selenium_IDE_Recorder",
      "__lastWatirAlert",
    ];
    const present = names.filter(name => typeof window[name] !== "undefined");
    try {
      for (const key of Object.getOwnPropertyNames(document)) {
        if (/^\$?cdc_/.test(key)) present.push("document." + key);
      }
    } catch (error) {
      /* document closed */
    }
    return { present };
  });

  read("fonts.probe", () => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    const measure = family => {
      const clean = String(family).replace(/['"]/g, "");
      context.font = "40px '" + clean + "', sans-serif";
      return Math.round(context.measureText("mmmmmmmmmmlli").width * 1000) / 1000;
    };
    const hasCheck = typeof document.fonts !== "undefined" && document.fonts && typeof document.fonts.check === "function";
    const widths = {};
    const checked = {};
    for (const family of probeFonts) {
      if (typeof family !== "string" || !family) continue;
      widths[family] = measure(family);
      if (hasCheck) checked[family] = document.fonts.check("12px '" + String(family).replace(/['"]/g, "") + "'");
    }
    return { baseline: measure("__lc_missing_family__"), widths, checked };
  });

  // ---- WebGL debug extension (a software renderer hides it; a real GPU does not)
  read("webgl.debugExtension", () => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (!gl) return { available: false };
    const supported = typeof gl.getSupportedExtensions === "function" ? gl.getSupportedExtensions() : [];
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    return {
      available: true,
      supported: Array.isArray(supported) ? supported.includes("WEBGL_debug_renderer_info") : null,
      extension: Boolean(extension),
      vendor: extension ? gl.getParameter(extension.UNMASKED_VENDOR_WEBGL) : null,
    };
  });

  // ---- media devices (empty in a shell build, listed on a real machine)
  if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === "function") {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      out["mediaDevices.devices"] = {
        count: list.length,
        kinds: list.map(device => device.kind),
        idLengths: list.map(device => String(device.deviceId || "").length),
      };
    } catch (error) {
      out["mediaDevices.devices"] = { error: String(error && error.message ? error.message : error) };
    }
  } else {
    out["mediaDevices.devices"] = null;
  }

  if (probeCapture && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function") {
    try {
      const stream = await Promise.race([
        navigator.mediaDevices.getUserMedia({ audio: true, video: true }),
        new Promise(resolve => setTimeout(() => resolve(null), 6000)),
      ]);
      out["mediaDevices.capture"] = stream
        ? { resolved: true, tracks: stream.getTracks().map(track => track.kind), active: stream.active }
        : { resolved: false, reason: "getUserMedia did not settle in 6s" };
    } catch (error) {
      out["mediaDevices.capture"] = { resolved: false, reason: String(error && (error.name || error.message)) };
    }
  } else {
    out["mediaDevices.capture"] = null;
  }

  // ---- the same concealment inside a Worker
  if (typeof Worker === "function" && typeof Blob === "function") {
    try {
      const source =
        "self.onmessage=function(){self.postMessage({webdriver:navigator.webdriver,cores:navigator.hardwareConcurrency,memory:navigator.deviceMemory,platform:navigator.platform,languages:Array.from(navigator.languages||[]),href:String(self.location.href)});};";
      const workerUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      const worker = new Worker(workerUrl);
      const message = await new Promise(resolve => {
        const timer = setTimeout(() => resolve({ timeout: true }), 2000);
        worker.onmessage = event => {
          clearTimeout(timer);
          resolve(event.data);
        };
        worker.onerror = event => {
          clearTimeout(timer);
          resolve({ error: String((event && event.message) || event) });
        };
        worker.postMessage(0);
      });
      worker.terminate();
      out.worker = message;
    } catch (error) {
      out.worker = { error: String(error && error.message ? error.message : error) };
    }
  } else {
    out.worker = null;
  }

  return out;
}

const SOFTWARE_RENDERER_RE = /llvmpipe|swiftshader|software\s+(?:renderer|rasterizer)|microsoft\s+basic\s+render/i;

/**
 * The whole assertion engine as one self-contained expression, so the Python SDK can evaluate the very same
 * rules inside the page instead of porting them.
 */
export const FINGERPRINT_COHERENCE_SOURCE =
  "(function () {" +
  "var REGION_TIMEZONES = " + JSON.stringify(REGION_TIMEZONES) + ";" +
  "var HOST_BY_PLATFORM = " + JSON.stringify(HOST_BY_PLATFORM) + ";" +
  "var HOST_BY_UA_CH_PLATFORM = " + JSON.stringify(HOST_BY_UA_CH_PLATFORM) + ";" +
  "var HEADLESS_UA_TOKEN = " + HEADLESS_UA_TOKEN.toString() + ";" +
  "var SOFTWARE_RENDERER_RE = " + SOFTWARE_RENDERER_RE.toString() + ";" +
  primarySubtag.toString() + ";" +
  regionSubtag.toString() + ";" +
  check.toString() + ";" +
  hostOfNavigatorPlatform.toString() + ";" +
  hostOfUserAgent.toString() + ";" +
  hostOfRenderer.toString() + ";" +
  chromeMajorOf.toString() + ";" +
  vendorToken.toString() + ";" +
  isNativeSource.toString() + ";" +
  assertFingerprintCoherence.toString() + ";" +
  "return assertFingerprintCoherence;" +
  "})()";

/** The page-side reader as source text. The Python SDK vendors this exact string. */
export const FINGERPRINT_SNAPSHOT_SOURCE = collectSnapshot.toString();

/** Run the page-side reader against a Playwright page. */
export async function collectPageSnapshot(page, { timezone, probeFonts, capture } = {}) {
  if (!page || typeof page.evaluate !== "function") {
    throw new TypeError("collectPageSnapshot requires a Playwright Page");
  }
  return page.evaluate(collectSnapshot, {
    timezone: timezone ?? null,
    probeFonts: Array.isArray(probeFonts) ? probeFonts : [],
    capture: capture === true,
  });
}

function check(id, field, actual, expected, consistent, reason, severity = "assert") {
  return { id, field, actual, expected, consistent, reason, severity };
}

function hostOfNavigatorPlatform(platform) {
  if (typeof platform !== "string") return null;
  if (HOST_BY_PLATFORM[platform]) return HOST_BY_PLATFORM[platform];
  const lowered = platform.toLowerCase();
  if (lowered.includes("mac")) return "darwin";
  if (lowered.includes("win")) return "win32";
  if (lowered.includes("linux")) return "linux";
  return null;
}

function hostOfUserAgent(userAgent) {
  if (typeof userAgent !== "string") return null;
  if (/Macintosh|Mac OS X/.test(userAgent)) return "darwin";
  if (/Windows NT/.test(userAgent)) return "win32";
  if (/X11; Linux|Linux x86_64|Linux aarch64/.test(userAgent)) return "linux";
  return null;
}

function hostOfRenderer(renderer) {
  if (typeof renderer !== "string") return null;
  if (/Metal|Apple/i.test(renderer)) return "darwin";
  if (/Direct3D|D3D11/i.test(renderer)) return "win32";
  // Mesa, OpenGL, and Linux drivers (radeonsi/nouveau/llvmpipe) win over GPU-family tokens like
  // NVIDIA/Radeon/Intel(R) UHD that appear on both Windows and Linux.
  if (/Mesa|OpenGL|llvmpipe|radeonsi|nouveau|Vulkan/i.test(renderer)) return "linux";
  if (/NVIDIA|Intel\(R\) UHD|Radeon/i.test(renderer)) return "win32";
  return null;
}

function chromeMajorOf(userAgent) {
  const match = /Chrome\/(\d+)/.exec(String(userAgent || ""));
  return match ? match[1] : null;
}

function vendorToken(value) {
  const match = /\(([^)]+)\)/.exec(String(value || ""));
  return match ? match[1].trim().toLowerCase() : null;
}

function isNativeSource(source) {
  return typeof source === "string" && /\{\s*\[native code\]\s*\}/.test(source);
}

/**
 * Pure cross-field consistency engine.
 *
 * raw: the snapshot returned by collectPageSnapshot()
 * options:
 *   stealth        - the stealth layer is enabled (webdriver must be false, patches must look native)
 *   fingerprint    - the fingerprint layer is enabled (determinism and font spoofing are asserted)
 *   probeFonts     - font families the fingerprint claims to install
 *   expectedLocale / expectedTimezone - optional expectations already asserted elsewhere
 */
export function assertFingerprintCoherence(raw, options = {}) {
  const stealth = Boolean(options.stealth);
  const fingerprint = Boolean(options.fingerprint);
  // Only assert locale <-> time zone interlock when an alignment was deliberately applied; a host can
  // legitimately run en-US in Asia/Taipei, and reporting that as a failure would be noise.
  const aligned = Boolean(options.aligned);
  const checks = [];
  const get = key => raw[key];
  const number = value => (typeof value === "number" && Number.isFinite(value) ? value : null);

  // 1. User-Agent <-> navigator.platform
  const navHost = hostOfNavigatorPlatform(get("navigator.platform"));
  const uaHost = hostOfUserAgent(get("navigator.userAgent"));
  checks.push(
    check(
      "ua.platform",
      "navigator.platform",
      get("navigator.platform"),
      uaHost || "a platform token in the User-Agent",
      navHost === null || uaHost === null ? null : navHost === uaHost,
      navHost === null || uaHost === null
        ? "could not derive the platform from navigator.platform or the User-Agent"
        : navHost === uaHost
          ? "the User-Agent platform token and navigator.platform name the same OS (" + navHost + ")"
          : "the User-Agent describes " + uaHost + " but navigator.platform says " + navHost
    )
  );

  // 2. userAgentData <-> navigator.platform
  const uaData = get("userAgentData");
  if (uaData && uaData.present) {
    const chHost = HOST_BY_UA_CH_PLATFORM[uaData.platform] || null;
    checks.push(
      check(
        "uaCh.platform",
        "userAgentData.platform",
        uaData.platform,
        "a platform that matches navigator.platform",
        chHost === null || navHost === null ? null : chHost === navHost,
        chHost === null || navHost === null
          ? "userAgentData.platform could not be mapped to an OS"
          : chHost === navHost
            ? "userAgentData.platform and navigator.platform agree"
            : "userAgentData reports " + uaData.platform + " while navigator.platform reports " + get("navigator.platform")
      )
    );
    const uaMajor = chromeMajorOf(get("navigator.userAgent"));
    const brandMajor = (uaData.brands || []).find(entry => /Chromium|Chrome/.test(entry.brand));
    checks.push(
      check(
        "uaCh.brandVersion",
        "userAgentData.brands",
        brandMajor ? brandMajor.version : null,
        uaMajor,
        uaMajor === null || !brandMajor ? null : brandMajor.version === uaMajor,
        uaMajor === null || !brandMajor
          ? "no comparable Chrome version in the User-Agent and userAgentData.brands"
          : brandMajor.version === uaMajor
            ? "userAgentData brand version matches the User-Agent Chrome version"
            : "userAgentData advertises Chrome " + brandMajor.version + " but the User-Agent says " + uaMajor
      )
    );
  }

  // 3. WebGL vendor/renderer <-> platform
  const webgl = get("webgl");
  if (webgl && webgl.available && webgl.renderer) {
    const rendererHost = hostOfRenderer(webgl.renderer);
    checks.push(
      check(
        "webgl.platform",
        "webgl.UNMASKED_RENDERER_WEBGL",
        webgl.renderer,
        "a renderer family that matches the platform",
        rendererHost === null || navHost === null ? null : rendererHost === navHost,
        rendererHost === null
          ? "the WebGL renderer string has no recognisable platform family"
          : navHost === null
            ? "the navigator platform is not recognisable, cannot compare with the renderer"
            : rendererHost === navHost
              ? "the WebGL renderer family matches the platform (" + navHost + ")"
              : "the WebGL renderer looks like " + rendererHost + " but the platform is " + navHost
      )
    );
    const vendorInVendor = vendorToken(webgl.vendor);
    const vendorInRenderer = vendorToken(webgl.renderer);
    checks.push(
      check(
        "webgl.vendorAgreement",
        "webgl.UNMASKED_VENDOR_WEBGL",
        webgl.vendor,
        "vendor name repeated by the renderer string",
        vendorInVendor === null || vendorInRenderer === null ? null : vendorInRenderer.includes(vendorInVendor),
        vendorInVendor === null || vendorInRenderer === null
          ? "the vendor string has no parenthesised vendor to compare"
          : vendorInRenderer.includes(vendorInVendor)
            ? "the vendor and renderer strings name the same GPU vendor"
            : "the vendor string (" + vendorInVendor + ") is not repeated in the renderer (" + vendorInRenderer + ")"
      )
    );
    const isSoftwareRenderer = SOFTWARE_RENDERER_RE.test(String(webgl.renderer));
    checks.push(
      check(
        "webgl.hardware",
        "webgl.UNMASKED_RENDERER_WEBGL",
        webgl.renderer,
        "consumer hardware GPU renderer (not a software rasterizer)",
        !isSoftwareRenderer,
        isSoftwareRenderer
          ? "WebGL renderer reports software rasterizer (" + webgl.renderer + ") instead of a consumer GPU"
          : "WebGL renderer reports a hardware GPU",
        fingerprint ? "assert" : "info"
      )
    );
  }

  // 4. Screen chain
  const screenWidth = number(get("screen.width"));
  const screenHeight = number(get("screen.height"));
  const availWidth = number(get("screen.availWidth"));
  const availHeight = number(get("screen.availHeight"));
  const colorDepth = number(get("screen.colorDepth"));
  const pixelDepth = number(get("screen.pixelDepth"));
  const dpr = number(get("window.devicePixelRatio"));
  const innerWidth = number(get("window.innerWidth"));
  const innerHeight = number(get("window.innerHeight"));
  const screenProblems = [];
  if (screenWidth !== null && availWidth !== null && availWidth > screenWidth) screenProblems.push("availWidth > width");
  if (screenHeight !== null && availHeight !== null && availHeight > screenHeight) screenProblems.push("availHeight > height");
  if (colorDepth !== null && pixelDepth !== null && colorDepth !== pixelDepth) screenProblems.push("colorDepth != pixelDepth");
  if (dpr !== null && dpr <= 0) screenProblems.push("devicePixelRatio <= 0");
  if (screenWidth !== null && innerWidth !== null && innerWidth > screenWidth) screenProblems.push("innerWidth > screen.width");
  if (screenHeight !== null && innerHeight !== null && innerHeight > screenHeight) screenProblems.push("innerHeight > screen.height");
  // A read failure must not pass as "consistent": only assert when the core fields were captured.
  const screenReadable = screenWidth !== null && screenHeight !== null && availWidth !== null && availHeight !== null;
  checks.push(
    check(
      "screen.chain",
      "screen.*",
      { width: screenWidth, height: screenHeight, availWidth, availHeight, colorDepth, pixelDepth, dpr, innerWidth, innerHeight },
      "avail <= full, depth fields equal, viewport inside the screen",
      !screenReadable ? null : screenProblems.length === 0,
      !screenReadable
        ? "the screen values could not be read, the chain was not checked"
        : screenProblems.length === 0
          ? "the screen, depth and viewport values are internally consistent"
          : "screen chain is inconsistent: " + screenProblems.join(", ")
    )
  );

  // 5. Intl locale <-> navigator.language/languages
  const intlLocale = get("Intl.locale");
  const navLanguage = get("navigator.language");
  const navLanguages = Array.isArray(get("navigator.languages")) ? get("navigator.languages") : [];
  checks.push(
    check(
      "locale.primary",
      "Intl.locale",
      intlLocale,
      navLanguage,
      primarySubtag(intlLocale) === primarySubtag(navLanguage) && primarySubtag(navLanguage) !== "" ? true : false,
      primarySubtag(intlLocale) === primarySubtag(navLanguage)
        ? "Intl and navigator.language agree on the primary language"
        : "Intl locale " + intlLocale + " and navigator.language " + navLanguage + " disagree"
    )
  );
  checks.push(
    check(
      "languages.first",
      "navigator.languages",
      navLanguages,
      navLanguage,
      navLanguages.length === 0 ? false : navLanguages[0] === navLanguage,
      navLanguages.length === 0
        ? "navigator.languages is empty"
        : navLanguages[0] === navLanguage
          ? "navigator.languages[0] equals navigator.language"
          : "navigator.languages[0] (" + navLanguages[0] + ") differs from navigator.language (" + navLanguage + ")"
    )
  );

  // 6. Language region <-> time zone
  const languageRegion = regionSubtag(navLanguage) || regionSubtag(navLanguages[0]);
  const timeZone = get("Intl.timeZone");
  if (languageRegion && REGION_TIMEZONES[languageRegion]) {
    const allowed = REGION_TIMEZONES[languageRegion];
    checks.push(
      check(
        "locale.timezoneRegion",
        "Intl.timeZone",
        timeZone,
        allowed,
        allowed.includes(timeZone),
        allowed.includes(timeZone)
          ? "the time zone " + timeZone + " is used in the language region " + languageRegion
          : "the time zone " + timeZone + " is not used in the language region " + languageRegion,
        aligned || fingerprint ? "assert" : "info"
      )
    );
  }

  // 7. Notification permission surfaces
  const permissions = get("permissions.notifications") || {};
  // Notification.permission only ever reports default/granted/denied; "prompt" is the query
  // vocabulary. A "prompt:prompt" pair is unreachable in a real browser and must not pass.
  const permissionPairs = new Set(["default:prompt", "granted:granted", "denied:denied"]);
  const permissionConsistent =
    permissions.notificationPermission == null || permissions.queryState == null
      ? null
      : permissionPairs.has(permissions.notificationPermission + ":" + permissions.queryState);
  checks.push(
    check(
      "permissions.notifications",
      "Notification.permission",
      { notificationPermission: permissions.notificationPermission, queryState: permissions.queryState },
      "Notification.permission and permissions.query agree",
      permissionConsistent,
      permissionConsistent === null
        ? "Notification.permission or permissions.query is unavailable"
        : permissionConsistent
          ? "Notification.permission and permissions.query agree"
          : "Notification.permission (" +
            permissions.notificationPermission +
            ") and permissions.query (" +
            permissions.queryState +
            ") disagree"
    )
  );

  // 8. navigator.webdriver
  const webdriver = get("navigator.webdriver");
  checks.push(
    check(
      "webdriver.reported",
      "navigator.webdriver",
      webdriver,
      stealth ? false : "boolean",
      stealth ? webdriver === false : typeof webdriver === "boolean",
      stealth
        ? webdriver === false
          ? "navigator.webdriver is hidden"
          : "navigator.webdriver is still exposed as " + webdriver + " although the stealth layer is on"
        : "reported as exposed by the browser (no stealth layer)",
      stealth ? "assert" : "info"
    )
  );

  // 9. Patch integrity: every patched function must look native
  const patchSources = [
    ["integrity.functionToString.source", get("integrity.functionToString.source")],
    ["integrity.canvas.toDataURL", get("integrity.canvas.toDataURL")],
    ["integrity.canvas.getImageData", get("integrity.canvas.getImageData")],
    ["integrity.canvas.measureText", get("integrity.canvas.measureText")],
    ["integrity.permissions.query", get("integrity.permissions.query")],
    ["integrity.rtc.createOffer", get("integrity.rtc.createOffer")],
  ];
  if (get("speechSynthesis.voices") !== null) patchSources.push(["integrity.speech.getVoices", get("integrity.speech.getVoices")]);
  if (get("integrity.webdriver") && typeof get("integrity.webdriver").getterSource === "string") {
    patchSources.push(["integrity.webdriver.getter", get("integrity.webdriver").getterSource]);
  }
  if (get("integrity.notification.permission") && typeof get("integrity.notification.permission").getterSource === "string") {
    patchSources.push(["integrity.notification.permission", get("integrity.notification.permission").getterSource]);
  }
  const notNative = patchSources.filter(([, source]) => !isNativeSource(source)).map(([field]) => field);
  checks.push(
    check(
      "integrity.nativeToString",
      "Function.prototype.toString",
      notNative.length === 0 ? "all patched surfaces report native code" : notNative,
      "every patched function reports [native code]",
      stealth || fingerprint ? notNative.length === 0 : null,
      notNative.length === 0
        ? "every probed patched function reports [native code]"
        : "not reported as native: " + notNative.join(", "),
      stealth || fingerprint ? "assert" : "info"
    )
  );

  // 10. Descriptor shapes
  const descriptorProblems = [];
  for (const key of ["integrity.webdriver", "integrity.plugins"]) {
    const descriptor = get(key);
    if (!descriptor) {
      if (stealth) descriptorProblems.push(key + " is missing");
      continue;
    }
    if (descriptor.kind !== "accessor") descriptorProblems.push(key + " is not an accessor");
    if (descriptor.enumerable !== true) descriptorProblems.push(key + " is not enumerable");
    if (descriptor.configurable !== true) descriptorProblems.push(key + " is not configurable");
    if (descriptor.hasSetter) descriptorProblems.push(key + " has an unexpected setter");
  }
  const toStringDescriptor = get("integrity.functionToString");
  if (toStringDescriptor) {
    if (toStringDescriptor.enumerable !== false) descriptorProblems.push("Function.prototype.toString is enumerable");
    if (toStringDescriptor.writable !== true) descriptorProblems.push("Function.prototype.toString is not writable");
    if (toStringDescriptor.configurable !== true) descriptorProblems.push("Function.prototype.toString is not configurable");
  }
  checks.push(
    check(
      "integrity.descriptors",
      "property descriptors",
      descriptorProblems.length === 0 ? "native shapes" : descriptorProblems,
      "IDL accessors are enumerable, configurable, setter-free; toString is writable/configurable",
      stealth || fingerprint ? descriptorProblems.length === 0 : null,
      descriptorProblems.length === 0
        ? "patched properties use native descriptor shapes"
        : descriptorProblems.join("; "),
      stealth || fingerprint ? "assert" : "info"
    )
  );

  // 11. Prototype chain / plugin identity
  const pluginProblems = [];
  if (get("plugins.instanceofPluginArray") !== true) pluginProblems.push("navigator.plugins is not a PluginArray");
  if (get("mimeTypes.instanceofMimeTypeArray") !== true) pluginProblems.push("navigator.mimeTypes is not a MimeTypeArray");
  const pluginsLength = number(get("navigator.plugins.length"));
  const mimeLength = number(get("navigator.mimeTypes.length"));
  if (pluginsLength === null || pluginsLength <= 0) pluginProblems.push("navigator.plugins is empty");
  if (mimeLength === null || mimeLength <= 0) pluginProblems.push("navigator.mimeTypes is empty");
  const firstMime = get("mimeTypes.first");
  if (firstMime && firstMime.sameAsFirstPlugin !== true) pluginProblems.push("mimeTypes[0].enabledPlugin is not plugins[0]");
  checks.push(
    check(
      "prototype.plugins",
      "navigator.plugins",
      { length: pluginsLength, mimeLength, toStringTag: get("plugins.toStringTag") },
      "PluginArray/MimeTypeArray instances with matching prototypes",
      stealth || fingerprint ? pluginProblems.length === 0 : null,
      pluginProblems.length === 0
        ? "plugins/mimeTypes use the real prototypes and reference each other"
        : pluginProblems.join("; "),
      stealth || fingerprint ? "assert" : "info"
    )
  );

  // 12. Determinism (same profile -> same Canvas/Audio values)
  const canvasFirst = get("canvas.first") || {};
  const canvasSecond = get("canvas.second") || {};
  const canvasSame = get("canvas.sameObject.twice") || {};
  const canvasDeterministic =
    canvasFirst.dataURL && canvasSecond.dataURL
      ? canvasFirst.dataURL === canvasSecond.dataURL && canvasFirst.imageData === canvasSecond.imageData
      : null;
  checks.push(
    check(
      "determinism.canvas",
      "canvas",
      { first: canvasFirst.dataURL, second: canvasSecond.dataURL },
      "identical drawings hash identically",
      canvasDeterministic,
      canvasDeterministic === null
        ? "canvas could not be rendered"
        : canvasDeterministic
          ? "two renderings of the same drawing hash identically"
          : "the same drawing hashed differently in one page",
      fingerprint ? "assert" : "info"
    )
  );
  const canvasRepeatReadable = typeof canvasSame.sameDataURL === "boolean" && typeof canvasSame.sameImageData === "boolean";
  checks.push(
    check(
      "determinism.canvasRepeat",
      "canvas",
      canvasSame,
      "repeated reads of one canvas stay stable",
      !canvasRepeatReadable ? null : canvasSame.sameDataURL && canvasSame.sameImageData,
      !canvasRepeatReadable
        ? "the repeated-read probe could not run"
        : canvasSame.sameDataURL && canvasSame.sameImageData
          ? "reading the same canvas twice returned identical values"
          : "reading the same canvas twice returned different values",
      fingerprint ? "assert" : "info"
    )
  );
  const audioFirst = get("audio.first");
  const audioSecond = get("audio.second");
  if (audioFirst !== null && audioFirst !== undefined) {
    checks.push(
      check(
        "determinism.audio",
        "audio",
        { first: audioFirst, second: audioSecond },
        "identical audio renderings hash identically",
        audioFirst === audioSecond,
        audioFirst === audioSecond
          ? "two renderings of the same audio graph hash identically"
          : "the same audio graph hashed differently",
        fingerprint ? "assert" : "info"
      )
    );
  }

  // 13. Speech voices agree with the language
  const voice = get("speechSynthesis.firstVoice");
  const voiceCount = number(get("speechSynthesis.voices"));
  checks.push(
    check(
      "voices.locale",
      "speechSynthesis.getVoices",
      voice ? { lang: voice.lang, count: voiceCount } : null,
      "first voice language matches navigator.language",
      !voice || !navLanguage ? null : primarySubtag(voice.lang) === primarySubtag(navLanguage),
      !voice
        ? "no speech voices were reported"
        : primarySubtag(voice.lang) === primarySubtag(navLanguage)
          ? "the first speech voice matches the page language"
          : "the first speech voice is " + voice.lang + " while the page language is " + navLanguage,
      fingerprint ? "assert" : "info"
    )
  );

  // 14. Hardware plausibility
  const cores = number(get("navigator.hardwareConcurrency"));
  const memory = number(get("navigator.deviceMemory"));
  const hardwareProblems = [];
  if (cores !== null && (!Number.isInteger(cores) || cores < 1 || cores > 64)) hardwareProblems.push("hardwareConcurrency is implausible");
  if (memory !== null && ![2, 4, 8, 16, 32].includes(memory)) hardwareProblems.push("deviceMemory is not a power of two");
  checks.push(
    check(
      "hardware.plausible",
      "navigator.hardwareConcurrency",
      { cores, memory },
      "cores 1..64, memory in {2,4,8,16,32}",
      cores === null || memory === null ? null : hardwareProblems.length === 0,
      cores === null || memory === null
        ? "one or both hardware values could not be read, plausibility was not checked"
        : hardwareProblems.length === 0
          ? "hardware values are plausible"
          : hardwareProblems.join("; "),
      // Without the layers this is a report about the host, not an alignment assertion.
      stealth || fingerprint ? "assert" : "info"
    )
  );

  // 15. Font spoofing: a font the profile claims to install must measure differently from the fallback
  const probeFonts = Array.isArray(options.probeFonts) ? options.probeFonts.filter(Boolean).slice(0, 6) : [];
  const fontProbe = get("fonts.probe");
  if (fingerprint && probeFonts.length > 0 && fontProbe && typeof fontProbe.baseline === "number") {
    const widths = fontProbe.widths || {};
    const measured = probeFonts.filter(name => typeof widths[name] === "number");
    const distinct = measured.filter(name => Math.abs(widths[name] - fontProbe.baseline) > 0.01);
    const checked = fontProbe.checked || {};
    const allInstalled = measured.length > 0 && measured.every(name => checked[name] === true);
    checks.push(
      check(
        "fonts.installed",
        "document.fonts.check",
        { measured: measured.length, distinct: distinct.length, checked: Object.keys(checked).length },
        "claimed fonts measure unlike the generic fallback and are reported installed",
        measured.length > 0 ? distinct.length > 0 && allInstalled : null,
        measured.length === 0
          ? "no probe font could be measured"
          : distinct.length > 0 && allInstalled
            ? "the spoofed font set is observable: fonts differ from the fallback and report as installed"
            : "claimed fonts are not observable (distinct=" +
              distinct.length +
              ", document.fonts.check=" +
              (allInstalled ? "true" : "false") +
              ")",
        "assert"
      )
    );
  }

  // 16. Headless UA token
  if (stealth) {
    const uaValue = get("navigator.userAgent");
    const uaReadable = typeof uaValue === "string" && uaValue.length > 0;
    checks.push(
      check(
        "ua.headlessToken",
        "navigator.userAgent",
        uaValue,
        "no HeadlessChrome token",
        !uaReadable ? null : !HEADLESS_UA_TOKEN.test(uaValue),
        !uaReadable
          ? "the User-Agent could not be read, the token was not checked"
          : HEADLESS_UA_TOKEN.test(uaValue)
            ? "the User-Agent still contains the HeadlessChrome token"
            : "the User-Agent carries no HeadlessChrome token"
      )
    );
  }

  // 17. Device pixel ratio plausibility for the platform
  if (dpr !== null && navHost === "darwin") {
    checks.push(
      check(
        "dpr.platform",
        "window.devicePixelRatio",
        dpr,
        ">= 1.5 on macOS Retina hardware",
        dpr >= 1.5,
        dpr >= 1.5 ? "the Retina devicePixelRatio matches the macOS platform" : "macOS reports devicePixelRatio " + dpr,
        fingerprint ? "assert" : "info"
      )
    );
  }

  // 18. Headless-only surface coherence (window frame, pdf flag, connection/battery/heap, devices, leftovers)
  const frame = get("window.frame") || {};
  const frameOuterHeight = number(frame.outerHeight);
  const frameInnerHeight = number(frame.innerHeight);
  const frameChrome = frameOuterHeight !== null && frameInnerHeight !== null ? frameOuterHeight - frameInnerHeight : null;
  checks.push(
    check(
      "headless.windowFrame",
      "window.outerHeight",
      { outerHeight: frameOuterHeight, innerHeight: frameInnerHeight, chromeHeight: frameChrome },
      "a real window has browser chrome around the viewport",
      frameChrome === null ? null : frameChrome >= 40,
      frameChrome === null
        ? "the window frame could not be read"
        : frameChrome >= 40
          ? "the window frame leaves room for browser chrome"
          : "outerHeight - innerHeight is " + frameChrome + ", which is a headless tell",
      stealth ? "assert" : "info"
    )
  );

  const pdfViewer = get("navigator.pdfViewerEnabled");
  const pdfReadable = typeof pdfViewer === "boolean" && pluginsLength !== null;
  checks.push(
    check(
      "pdf.plugins",
      "navigator.pdfViewerEnabled",
      { pdfViewerEnabled: pdfViewer, plugins: pluginsLength },
      "the PDF viewer flag agrees with the plugin list",
      !pdfReadable ? null : (pluginsLength > 0) === pdfViewer,
      !pdfReadable
        ? "pdfViewerEnabled or the plugin list could not be read"
        : (pluginsLength > 0) === pdfViewer
          ? "pdfViewerEnabled and the plugin list agree"
          : "pdfViewerEnabled is " + pdfViewer + " while navigator.plugins.length is " + pluginsLength,
      stealth ? "assert" : "info"
    )
  );

  const connection = get("navigator.connection") || { present: false };
  checks.push(
    check(
      "device.connection",
      "navigator.connection",
      connection,
      "NetworkInformation is exposed",
      connection.present === true,
      connection.present ? "navigator.connection is exposed" : "navigator.connection is missing",
      stealth ? "assert" : "info"
    )
  );

  const battery = get("navigator.battery") || { available: false };
  checks.push(
    check(
      "device.battery",
      "navigator.getBattery",
      battery,
      "the Battery Status API is exposed",
      battery.available === true,
      battery.available ? "navigator.getBattery is exposed" : "navigator.getBattery is missing",
      stealth ? "assert" : "info"
    )
  );

  const heap = get("performance.memory") || { present: false };
  checks.push(
    check(
      "device.memory",
      "performance.memory",
      heap,
      "performance.memory is exposed",
      heap.present === true,
      heap.present ? "performance.memory is exposed" : "performance.memory is missing",
      stealth ? "assert" : "info"
    )
  );

  const devices = get("mediaDevices.devices");
  const deviceProblems = [];
  if (!devices || devices.error) deviceProblems.push("enumerateDevices failed");
  else {
    if (devices.count < 1) deviceProblems.push("no media device is listed");
    if (Array.isArray(devices.idLengths) && devices.idLengths.some(length => length === 0)) {
      deviceProblems.push("a device has an empty deviceId");
    }
  }
  checks.push(
    check(
      "media.devices",
      "navigator.mediaDevices.enumerateDevices",
      devices,
      "audio and video devices are listed with stable ids",
      deviceProblems.length === 0 ? true : false,
      deviceProblems.length === 0 ? "media devices are listed with ids" : deviceProblems.join("; "),
      stealth ? "assert" : "info"
    )
  );

  const capture = get("mediaDevices.capture");
  if (capture) {
    const captureProblems = [];
    if (capture.resolved !== true) captureProblems.push(capture.reason || "getUserMedia did not resolve");
    if (Array.isArray(capture.tracks) && capture.tracks.length === 0) captureProblems.push("the stream has no track");
    checks.push(
      check(
        "media.capture",
        "navigator.mediaDevices.getUserMedia",
        capture,
        "a granted capture request resolves to a live stream",
        captureProblems.length === 0 ? true : false,
        captureProblems.length === 0 ? "getUserMedia resolves to a live stream" : captureProblems.join("; "),
        "assert"
      )
    );
  }

  const secureContext = get("window.isSecureContext");
  checks.push(
    check(
      "uaData.exposed",
      "navigator.userAgentData",
      Boolean(get("userAgentData") && get("userAgentData").present),
      "userAgentData is exposed in a secure context",
      secureContext === false ? null : Boolean(get("userAgentData") && get("userAgentData").present),
      secureContext === false
        ? "not a secure context, so userAgentData is legitimately absent"
        : get("userAgentData") && get("userAgentData").present
          ? "navigator.userAgentData is exposed"
          : "navigator.userAgentData is missing in a secure context",
      stealth ? "assert" : "info"
    )
  );

  const worker = get("worker");
  const workerProblems = [];
  if (!worker || worker.timeout || worker.error) workerProblems.push("the worker probe did not answer");
  else {
    if (stealth && worker.webdriver !== false) workerProblems.push("navigator.webdriver is " + String(worker.webdriver) + " inside the worker");
    if (number(worker.cores) !== null && cores !== null && number(worker.cores) !== cores) {
      workerProblems.push("the worker reports " + worker.cores + " cores while the page reports " + cores);
    }
    if (number(worker.memory) !== null && memory !== null && number(worker.memory) !== memory) {
      workerProblems.push("the worker reports " + worker.memory + " GB while the page reports " + memory);
    }
    if (Array.isArray(worker.languages) && navLanguages.length && primarySubtag(worker.languages[0]) !== primarySubtag(navLanguages[0])) {
      workerProblems.push("the worker language differs from the page language");
    }
  }
  checks.push(
    check(
      "worker.identity",
      "Worker navigator",
      worker,
      "the worker reports the same identity as the page",
      workerProblems.length === 0 ? true : false,
      workerProblems.length === 0 ? "the worker reports the same identity as the page" : workerProblems.join("; "),
      stealth ? "assert" : "info"
    )
  );

  const artifacts = get("artifacts");
  const artifactsReadable = artifacts && Array.isArray(artifacts.present);
  const leftovers = artifactsReadable ? artifacts.present : [];
  checks.push(
    check(
      "artifacts.clean",
      "window automation leftovers",
      leftovers,
      "no CDP/Selenium/Phantom/Nightmare/Watir globals",
      !artifactsReadable ? null : leftovers.length === 0,
      !artifactsReadable
        ? "the automation-leftover scan could not run"
        : leftovers.length === 0
          ? "no automation leftovers are present"
          : "automation leftovers: " + leftovers.join(", "),
      stealth ? "assert" : "info"
    )
  );

  const debugExtension = get("webgl.debugExtension") || { available: false };
  checks.push(
    check(
      "webgl.debugExtension",
      "WEBGL_debug_renderer_info",
      debugExtension,
      "a hardware renderer exposes the debug renderer extension",
      debugExtension.available
        ? debugExtension.extension === true && debugExtension.supported !== false
        : null,
      !debugExtension.available
        ? "WebGL is unavailable"
        : debugExtension.extension === true
          ? "WEBGL_debug_renderer_info is available"
          : "WEBGL_debug_renderer_info is missing (software renderer tell)",
      fingerprint ? "assert" : "info"
    )
  );

  const assertions = checks.filter(item => item.severity !== "info" && item.consistent !== null);
  const failed = assertions.filter(item => item.consistent === false);
  return {
    checks,
    summary: {
      total: checks.length,
      assertions: assertions.length,
      passed: assertions.length - failed.length,
      failed: failed.length,
      failedFields: failed.map(item => item.id),
      allConsistent: failed.length === 0,
      informational: checks.filter(item => item.severity === "info").length,
    },
  };
}
