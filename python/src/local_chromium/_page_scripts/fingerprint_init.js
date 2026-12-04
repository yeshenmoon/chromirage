function fingerprintInit(config) {
  "use strict";
  const GUARD = Symbol.for("chromirage.fingerprint.v1");
  if (typeof globalThis === "object" && globalThis !== null) {
    if (globalThis[GUARD]) return;
    try { Object.defineProperty(globalThis, GUARD, { value: true, enumerable: false, configurable: false }); } catch {}
  }
  const cfg = config || {};
  const PATCHED = new WeakMap();
  const ORIGINAL_TO_STRING = Function.prototype.toString;

  // A `function(){}` declaration carries an own, non-configurable `prototype` property that native
  // IDL methods do not have; `getOwnPropertyNames(fn)` would flag every wrapper at once. Wrap it in
  // a Proxy whose shorthand-method target has no own `prototype` and is non-constructable; the apply
  // trap forwards with the caller's `this` and the original closure stays intact.
  function nativeShape(fn) {
    if (!fn || !Object.prototype.hasOwnProperty.call(fn, "prototype")) return fn;
    try {
      const methodHolder = { lcNative() {} };
      return new Proxy(methodHolder.lcNative, {
        apply(target, thisArg, args) {
          return Reflect.apply(fn, thisArg, args);
        },
        get(target, prop, receiver) {
          if (prop === "prototype") return undefined;
          if (prop === "arguments" || prop === "caller") throw new TypeError("Illegal invocation");
          return Reflect.get(fn, prop, receiver);
        },
        getOwnPropertyDescriptor(target, prop) {
          if (prop === "prototype" || prop === "arguments" || prop === "caller") return undefined;
          const desc = Object.getOwnPropertyDescriptor(fn, prop);
          if (desc) desc.configurable = true;
          return desc;
        },
        has(target, prop) {
          if (prop === "prototype" || prop === "arguments" || prop === "caller") return false;
          return Reflect.has(fn, prop);
        },
        ownKeys() {
          return Reflect.ownKeys(fn).filter(key => key !== "prototype" && key !== "arguments" && key !== "caller");
        },
        defineProperty(target, prop, desc) {
          return Reflect.defineProperty(fn, prop, desc);
        },
        deleteProperty(target, prop) {
          return Reflect.deleteProperty(fn, prop);
        },
        getPrototypeOf() {
          return Function.prototype;
        },
      });
    } catch (error) {
      return fn;
    }
  }

  function markNative(fn, label, arity) {
    fn = nativeShape(fn);
    const name = label || "anonymous";
    PATCHED.set(fn, "function " + name + "() { [native code] }");
    try {
      Object.defineProperty(fn, "name", { value: name, configurable: true });
    } catch (error) {
      /* frozen */
    }
    if (typeof arity === "number") {
      try {
        Object.defineProperty(fn, "length", { value: arity, configurable: true });
      } catch (error) {
        /* frozen */
      }
    }
    return fn;
  }

  function define(target, prop, descriptor) {
    try {
      Object.defineProperty(target, prop, descriptor);
      return true;
    } catch (error) {
      return false;
    }
  }

  function accessor(target, prop, get, set) {
    return define(target, prop, {
      get: markNative(get, "get " + prop),
      set: set ? markNative(set, "set " + prop) : undefined,
      enumerable: true,
      configurable: true,
    });
  }

  function wrapMethod(target, prop, factory) {
    const original = target && target[prop];
    if (typeof original !== "function") return false;
    const wrapper = factory(original);
    if (typeof wrapper !== "function") return false;
    const shaped = markNative(wrapper, prop, original.length);
    return define(target, prop, { value: shaped, writable: true, enumerable: true, configurable: true });
  }

  // toString integrity is installed by the stealth layer too; doing it here keeps the canvas/audio/
  // WebGL wrappers from being the one detectable difference when only the fingerprint is enabled.
  const toStringWrapper = markNative(function toString() {
    if (PATCHED.has(this)) return PATCHED.get(this);
    return ORIGINAL_TO_STRING.call(this);
  }, "toString", 0);
  define(Function.prototype, "toString", { value: toStringWrapper, writable: true, enumerable: false, configurable: true });

  // ---------------------------------------------------------------- navigator hardware
  if (typeof cfg.hardwareConcurrency === "number") {
    accessor(Navigator.prototype, "hardwareConcurrency", function hardwareConcurrency() {
      return cfg.hardwareConcurrency;
    });
  }
  if (typeof cfg.deviceMemory === "number") {
    accessor(Navigator.prototype, "deviceMemory", function deviceMemory() {
      return cfg.deviceMemory;
    });
  }
  if (cfg.platform) {
    accessor(Navigator.prototype, "platform", function platform() {
      return cfg.platform;
    });
  }
  if (Array.isArray(cfg.languages) && cfg.languages.length > 0) {
    const languageList = Object.freeze(cfg.languages.slice());
    accessor(Navigator.prototype, "languages", function languages() {
      return languageList;
    });
    accessor(Navigator.prototype, "language", function language() {
      return languageList[0];
    });
  }
  if (cfg.uaData && Array.isArray(cfg.uaData.brands) && cfg.uaData.brands.length > 0) {
    const meta = cfg.uaData;
    const brandList = meta.brands;
    const brandObjects = () => brandList.map(entry => ({ brand: entry[0], version: entry[1] }));
    const highEntropy = values => {
      const merged = { ...(values || {}) };
      merged.brands = brandObjects();
      merged.platform = String(meta.platform || (values && values.platform) || "");
      if (meta.platformVersion) merged.platformVersion = meta.platformVersion;
      if (meta.uaFullVersion) merged.uaFullVersion = meta.uaFullVersion;
      merged.mobile = Boolean(meta.mobile);
      merged.architecture = meta.architecture || (values && values.architecture) || "x86";
      merged.bitness = meta.bitness || (values && values.bitness) || "64";
      merged.model = "";
      merged.wow64 = false;
      return merged;
    };
    let target = navigator.userAgentData || null;
    const synthetic = !target && typeof window !== "undefined" && window.isSecureContext;
    if (synthetic) {
      target = {};
      define(navigator, "userAgentData", { value: target, enumerable: true, configurable: true });
    }
    const holder = synthetic ? target : target && Object.getPrototypeOf(target);
    if (target && holder) {
      accessor(holder, "brands", function brands() {
        return brandObjects();
      });
      accessor(holder, "mobile", function mobile() {
        return Boolean(meta.mobile);
      });
      accessor(holder, "platform", function platform() {
        return String(meta.platform || "");
      });
      if (synthetic) {
        define(target, "toJSON", {
          value: markNative(function toJSON() {
            return { brands: brandObjects(), mobile: Boolean(meta.mobile), platform: String(meta.platform || "") };
          }, "toJSON", 0),
          writable: true,
          enumerable: true,
          configurable: true,
        });
        define(target, "getHighEntropyValues", {
          value: markNative(function getHighEntropyValues() {
            return Promise.resolve(highEntropy({}));
          }, "getHighEntropyValues", 1),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        wrapMethod(holder, "getHighEntropyValues", original =>
          function getHighEntropyValues(hints) {
            return Promise.resolve(original.call(this, hints)).then(highEntropy, () => highEntropy({}));
          }
        );
      }
    }
  }

  // ---------------------------------------------------------------- screen chain
  if (cfg.screen) {
    const screenValues = cfg.screen;
    for (const key of ["width", "height", "availWidth", "availHeight", "colorDepth", "pixelDepth"]) {
      const value = screenValues[key];
      if (typeof value === "number") {
        accessor(Screen.prototype, key, function screenValue() {
          return value;
        });
      }
    }
    if (typeof screenValues.devicePixelRatio === "number") {
      const dpr = screenValues.devicePixelRatio;
      const shapedGetter = markNative(function devicePixelRatio() {
        return dpr;
      }, "get devicePixelRatio");
      define(window, "devicePixelRatio", {
        get: shapedGetter,
        enumerable: true,
        configurable: true,
      });
      const hasWindowAccessor =
        typeof Window !== "undefined" && Boolean(Object.getOwnPropertyDescriptor(Window.prototype, "devicePixelRatio"));
      if (hasWindowAccessor) {
        define(Window.prototype, "devicePixelRatio", {
          get: shapedGetter,
          enumerable: true,
          configurable: true,
        });
      }
    }
  }

  // ---------------------------------------------------------------- WebGL vendor/renderer
  if (cfg.webgl && (cfg.webgl.vendor || cfg.webgl.renderer)) {
    const vendorValue = cfg.webgl.vendor || "";
    const rendererValue = cfg.webgl.renderer || "";
    const DEBUG_EXTENSION = "WEBGL_debug_renderer_info";
    // Native getExtension returns the same object on every call for one context; keep one synthetic
    // instance per context (and give it a non-Object prototype like the real host object).
    const syntheticExtensions = new WeakMap();
    const syntheticExtension = context => {
      let ext = syntheticExtensions.get(context);
      if (!ext) {
        ext = Object.create(null);
        Object.defineProperty(ext, "UNMASKED_VENDOR_WEBGL", { value: 0x9245, enumerable: true, configurable: true });
        Object.defineProperty(ext, "UNMASKED_RENDERER_WEBGL", { value: 0x9246, enumerable: true, configurable: true });
        syntheticExtensions.set(context, ext);
      }
      return ext;
    };
    const patch = prototype => {
      if (!prototype) return;
      wrapMethod(prototype, "getParameter", original =>
        function getParameter(parameter) {
          if (parameter === 0x9245) return vendorValue;
          if (parameter === 0x9246) return rendererValue;
          return original.call(this, parameter);
        }
      );
      // A software renderer (SwiftShader) hides the extension and with it the strings; a real GPU always
      // exposes it, so synthesise it when the native implementation does not.
      const originalGetExtension = prototype.getExtension;
      wrapMethod(prototype, "getExtension", original =>
        function getExtension(name) {
          const result = original.call(this, name);
          if (!result && typeof name === "string" && name.toLowerCase() === DEBUG_EXTENSION.toLowerCase()) {
            return syntheticExtension(this);
          }
          return result;
        }
      );
      wrapMethod(prototype, "getSupportedExtensions", original =>
        function getSupportedExtensions() {
          const list = original.call(this);
          if (!Array.isArray(list)) return list;
          let nativeExtension = null;
          try { nativeExtension = originalGetExtension.call(this, DEBUG_EXTENSION); } catch (error) { nativeExtension = null; }
          if (nativeExtension) return list;
          return list.includes(DEBUG_EXTENSION) ? list : list.concat([DEBUG_EXTENSION]);
        }
      );
    };
    if (typeof WebGLRenderingContext === "function") patch(WebGLRenderingContext.prototype);
    if (typeof WebGL2RenderingContext === "function") patch(WebGL2RenderingContext.prototype);
  }

  // ---------------------------------------------------------------- Canvas noise
  const canvasSeed = (cfg.canvasSeed >>> 0) || 1;
  const hashBytes = (bytes, seed) => {
    let hash = seed >>> 0;
    for (let index = 0; index < bytes.length; index += 11) {
      hash = Math.imul(hash ^ bytes[index], 16777619) >>> 0;
    }
    return hash >>> 0;
  };
  const perturb = imageData => {
    const data = imageData && imageData.data;
    if (!data || data.length < 4) return imageData;
    let state = hashBytes(data, canvasSeed);
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    const pixelCount = data.length >> 2;
    const changes = 3 + (state % 4);
    for (let index = 0; index < changes; index++) {
      let pixel = next() % pixelCount;
      const channel = next() % 3;
      // Prefer mid-tone samples: black/white pixels are what exact-pixel probes compare byte for byte,
      // and a transparent canvas must stay all zero (sannysoft's TRANSPARENT_PIXEL probe).
      let at = pixel * 4 + channel;
      let suitable = false;
      for (let attempt = 0; attempt < 48; attempt++) {
        const candidate = data[at];
        if (candidate > 8 && candidate < 247 && data[pixel * 4 + 3] > 0) {
          suitable = true;
          break;
        }
        pixel = next() % pixelCount;
        at = pixel * 4 + channel;
      }
      if (!suitable) continue;
      const delta = (next() & 1) ? 1 : -1;
      const value = data[at] + delta;
      data[at] = value < 0 ? 0 : value > 255 ? 255 : value;
    }
    return imageData;
  };

  // Capture the unpatched reader first: encodeNoisy() must perturb exactly once, using the same
  // algorithm as getImageData(), so the two observable paths agree pixel for pixel.
  const ORIGINAL_GET_IMAGE_DATA = typeof CanvasRenderingContext2D === "function"
    ? CanvasRenderingContext2D.prototype.getImageData
    : null;

  if (ORIGINAL_GET_IMAGE_DATA) {
    wrapMethod(CanvasRenderingContext2D.prototype, "getImageData", original =>
      function getImageData(...args) {
        const result = original.apply(this, args);
        try {
          perturb(result);
        } catch (error) {
          /* detached buffer */
        }
        return result;
      }
    );
  }

  const encodeNoisy = (canvas, encode) => {
    try {
      const context = canvas.getContext("2d");
      if (!context || !ORIGINAL_GET_IMAGE_DATA) return encode(canvas);
      // Use the unpatched reader so the perturbation is applied exactly once.
      const imageData = ORIGINAL_GET_IMAGE_DATA.call(context, 0, 0, canvas.width, canvas.height);
      if (!imageData || !imageData.data || imageData.data.length === 0) return encode(canvas);
      perturb(imageData);
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      const copyContext = copy.getContext("2d");
      if (!copyContext) return encode(canvas);
      copyContext.putImageData(imageData, 0, 0);
      return encode(copy);
    } catch (error) {
      return encode(canvas);
    }
  };
  if (typeof HTMLCanvasElement === "function" && ORIGINAL_GET_IMAGE_DATA) {
    const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
    const originalToBlob = HTMLCanvasElement.prototype.toBlob;
    if (typeof originalToDataURL === "function") {
      wrapMethod(HTMLCanvasElement.prototype, "toDataURL", () =>
        function toDataURL(type, quality) {
          return encodeNoisy(this, canvas => originalToDataURL.call(canvas, type, quality));
        }
      );
    }
    if (typeof originalToBlob === "function") {
      wrapMethod(HTMLCanvasElement.prototype, "toBlob", () =>
        function toBlob(callback, type, quality) {
          return encodeNoisy(this, canvas => originalToBlob.call(canvas, callback, type, quality));
        }
      );
    }
  }

  // WebGL readPixels: same seed-driven perturbation so a GPU readback is not identical across profiles.
  if (typeof WebGLRenderingContext === "function") {
    for (const prototype of [WebGLRenderingContext.prototype, typeof WebGL2RenderingContext === "function" ? WebGL2RenderingContext.prototype : null]) {
      if (!prototype) continue;
      wrapMethod(prototype, "readPixels", original =>
        function readPixels(...args) {
          const result = original.apply(this, args);
          const pixels = args[6];
          if (pixels && pixels.length && (pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray)) {
            try {
              perturb({ data: pixels });
            } catch (error) {
              /* typed array unavailable */
            }
          }
          return result;
        }
      );
    }
  }

  // ---------------------------------------------------------------- Audio noise
  const audioSeed = (cfg.audioSeed >>> 0) || 1;
  const audioDelta = index => {
    let state = (audioSeed ^ Math.imul(index + 1, 2654435761)) >>> 0;
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state % 2001) / 1000000 - 0.001;
  };
  if (typeof AnalyserNode === "function") {
    wrapMethod(AnalyserNode.prototype, "getFloatFrequencyData", original =>
      function getFloatFrequencyData(array) {
        const result = original.call(this, array);
        if (array && array.length) {
          for (let index = 0; index < array.length; index += 7) {
            array[index] -= audioDelta(index);
          }
        }
        return result;
      }
    );
    wrapMethod(AnalyserNode.prototype, "getByteFrequencyData", original =>
      function getByteFrequencyData(array) {
        const result = original.call(this, array);
        if (array && array.length) {
          for (let index = 0; index < array.length; index += 13) {
            const delta = (audioDelta(index) * 255) | 0;
            if (delta !== 0) {
              const value = array[index] - delta;
              array[index] = value < 0 ? 0 : value > 255 ? 255 : value;
            }
          }
        }
        return result;
      }
    );
  }
  if (typeof AudioBuffer === "function") {
    // Perturb each channel exactly once: repeated reads must return byte-identical samples, and two
    // renderings of the same graph must produce the same noisy buffer.
    const NOISED_CHANNELS = new WeakMap();
    const ORIGINAL_GET_CHANNEL_DATA = AudioBuffer.prototype.getChannelData;
    const ensureChannelNoised = (buf, channel) => {
      const ch = channel >>> 0;
      const data = ORIGINAL_GET_CHANNEL_DATA.call(buf, ch);
      let applied = NOISED_CHANNELS.get(buf);
      if (!applied) {
        applied = new Set();
        NOISED_CHANNELS.set(buf, applied);
      }
      if (!applied.has(ch) && data && data.length) {
        for (let index = 0; index < data.length; index += 997) {
          data[index] += audioDelta(index) / 10000;
        }
        applied.add(ch);
      }
      return data;
    };
    wrapMethod(AudioBuffer.prototype, "getChannelData", () =>
      function getChannelData(channel) {
        return ensureChannelNoised(this, channel);
      }
    );
    if (typeof AudioBuffer.prototype.copyFromChannel === "function") {
      wrapMethod(AudioBuffer.prototype, "copyFromChannel", original =>
        function copyFromChannel(destination, channelNumber, bufferOffset) {
          try { ensureChannelNoised(this, channelNumber); } catch {}
          return original.call(this, destination, channelNumber, bufferOffset);
        }
      );
    }
  }

  // ---------------------------------------------------------------- font set
  const fonts = Array.isArray(cfg.fonts) ? cfg.fonts : [];
  const fontLookup = new Map();
  for (const name of fonts) fontLookup.set(String(name).toLowerCase(), name);
  const familyOf = fontShorthand => {
    if (typeof fontShorthand !== "string") return null;
    const afterSize = fontShorthand.split(/\d+(?:\.\d+)?(?:px|pt|em|rem|%|ex|ch|vw|vh)(?:\/[^\s]+)?\s+/i);
    const tail = (afterSize.length > 1 ? afterSize[afterSize.length - 1] : fontShorthand).trim();
    const first = tail.split(",")[0].trim();
    const match = /^(?:"([^"]+)"|'([^']+)'|([^,]+))$/.exec(first);
    const value = match ? match[1] || match[2] || match[3] : null;
    return value ? value.trim() : null;
  };
  const fontDelta = family => {
    let hash = 2166136261;
    const key = String(family).toLowerCase();
    for (let index = 0; index < key.length; index++) {
      hash = Math.imul(hash ^ key.charCodeAt(index), 16777619) >>> 0;
    }
    return 0.35 + (hash % 60) / 100;
  };

  if (typeof CanvasRenderingContext2D === "function") {
    wrapMethod(CanvasRenderingContext2D.prototype, "measureText", original =>
      function measureText(text) {
        const metrics = original.call(this, text);
        const family = familyOf(this.font);
        if (!family || !fontLookup.has(family.toLowerCase())) return metrics;
        const delta = fontDelta(family) * String(text).length;
        return new Proxy(metrics, {
          get(target, prop, receiver) {
            if (prop === "width") return target.width + delta;
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      }
    );
  }
  if (typeof FontFaceSet === "function") {
    wrapMethod(FontFaceSet.prototype, "check", original =>
      function check(font, text) {
        const family = familyOf(font);
        if (family && fontLookup.has(family.toLowerCase())) return true;
        return original.call(this, font, text);
      }
    );
  }

  // ---------------------------------------------------------------- speech voices
  if (typeof SpeechSynthesis === "function" && Array.isArray(cfg.voices) && cfg.voices.length) {
    const voices = cfg.voices.map(entry => {
      const voice = Object.create(SpeechSynthesisVoice.prototype);
      for (const key of ["name", "lang", "voiceURI", "localService", "default"]) {
        define(voice, key, { value: entry[key], enumerable: true, configurable: true });
      }
      return voice;
    });
    wrapMethod(SpeechSynthesis.prototype, "getVoices", () => function getVoices() {
      return voices.slice();
    });
  }
}