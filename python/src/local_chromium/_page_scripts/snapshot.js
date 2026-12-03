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