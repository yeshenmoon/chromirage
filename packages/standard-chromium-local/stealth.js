// Automation-signal concealment for the standard Playwright Chromium.
//
// Everything here is opt-in (launch option "stealth") and implemented by one init script that runs
// before any page script: it removes the "driven by automation" tells, restores the object shapes a
// real Chrome exposes (window.chrome, plugins/mimeTypes, userAgentData), keeps the notification
// permission surfaces agreeing with each other, and stops WebRTC from reporting a private/local IP
// when traffic leaves through the configured proxy.
//
// Every patched function, getter and setter reports "function ...() { [native code] }" through
// Function.prototype.toString, and every property is (re)defined with the descriptor a native IDL
// attribute uses (accessor + enumerable + configurable on the prototype), so property-descriptor and
// prototype-chain probes see the same shape a non-automated Chrome has.

const STEALTH_FLAGS = Object.freeze([
  // navigator.webdriver -> false
  "webdriver",
  // window.chrome with app/csi/loadTimes
  "chrome",
  // window.chrome.runtime (absent in headless Chromium)
  "chromeRuntime",
  // navigator.plugins / navigator.mimeTypes -> the built-in PDF viewer set
  "plugins",
  // Notification.permission and permissions.query("notifications") always agree
  "permissions",
  // RTCPeerConnection never surfaces a private/local IP in candidates or SDP
  "webrtc",
  // Function.prototype.toString / descriptor / prototype-chain integrity for everything above
  "patchIntegrity",
  // navigator.userAgentData (brands/platform/mobile) agrees with the User-Agent header
  "userAgentData",
  // headless-only gaps: deviceMemory, pdfViewerEnabled, connection/battery/heap, window frame, screen edges
  "deviceHints",
  // mediaDevices.enumerateDevices lists the machine's devices instead of an empty array
  "mediaDevices",
  // the same concealment inside classic Workers (webdriver, hardware, platform, language, location)
  "workers",
  // delete window/document automation leftovers (ChromeDriver, Selenium, Phantom, Nightmare, Watir, Cypress)
  "artifacts",
]);

const PLUGIN_DEFAULTS = Object.freeze([
  "PDF Viewer",
  "Chrome PDF Viewer",
  "Chromium PDF Viewer",
  "Microsoft Edge PDF Viewer",
  "WebKit built-in PDF",
]);

function blankSettings() {
  const out = {};
  for (const flag of STEALTH_FLAGS) out[flag] = true;
  return out;
}

/**
 * Validate the stealth option.
 *
 * - undefined / false / null -> null (feature off, launch arguments unchanged)
 * - true -> every layer on
 * - object -> every layer on except the ones explicitly set to false
 *
 * Returns { enabled: true, settings, plugins } or null.
 */
export function resolveStealthOption(value) {
  if (value === undefined || value === false || value === null) return null;
  const settings = blankSettings();
  if (value === true) return { enabled: true, settings, plugins: [...PLUGIN_DEFAULTS] };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("stealth must be a boolean or an object of per-layer booleans");
  }
  for (const [key, flag] of Object.entries(value)) {
    if (!STEALTH_FLAGS.includes(key) && key !== "plugins") {
      throw new TypeError(
        "stealth: unsupported option \"" + key + "\". Supported: " + [...STEALTH_FLAGS, "plugins"].join(", ") + "."
      );
    }
    if (key === "plugins") {
      // `plugins: false` turns the layer off; an array replaces the default plugin names. Both are
      // documented, so both are accepted here.
      if (flag === false) {
        settings.plugins = false;
        continue;
      }
      if (!Array.isArray(flag) || flag.length === 0 || !flag.every(name => typeof name === "string" && name.trim())) {
        throw new TypeError("stealth.plugins must be false or a non-empty array of plugin names");
      }
      continue;
    }
    if (typeof flag !== "boolean") {
      throw new TypeError("stealth." + key + " must be a boolean");
    }
    settings[key] = flag;
  }
  const plugins = Array.isArray(value.plugins) ? value.plugins.map(name => name.trim()) : [...PLUGIN_DEFAULTS];
  return { enabled: true, settings, plugins };
}

/** Map an "ordered" Playwright permission list onto the notification permission the page must report. */
export function notificationPermissionFrom(permissions) {
  if (!Array.isArray(permissions)) return "default";
  for (const entry of permissions) {
    if (typeof entry !== "string") continue;
    if (entry === "notifications" || entry.startsWith("notifications:")) {
      const [, state] = entry.split(":");
      if (state === "denied") return "denied";
      return "granted";
    }
  }
  return "default";
}

/**
 * The page-side init function. It is serialised with Function.prototype.toString and evaluated in the
 * page, so it must not close over anything from this module.
 */
function stealthInit(config) {
  const cfg = config || {};
  const settings = cfg.settings || {};
  const PATCHED = new WeakMap();
  const ORIGINAL_TO_STRING = Function.prototype.toString;

  function markNative(fn, label, arity) {
    fn = nativeShape(fn);
    const name = label || "anonymous";
    PATCHED.set(fn, "function " + name + "() { [native code] }");
    try {
      Object.defineProperty(fn, "name", { value: name, configurable: true });
    } catch (error) {
      /* frozen function */
    }
    if (typeof arity === "number") {
      try {
        Object.defineProperty(fn, "length", { value: arity, configurable: true });
      } catch (error) {
        /* frozen function */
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
    return define(target, prop, {
      value: shaped,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }

  // A `function(){}` declaration carries an own, non-configurable `prototype` property that native
  // IDL methods do not have; `getOwnPropertyNames(fn)` would flag every wrapper at once. Wrap it in
  // a Proxy whose target is an arrow function (no own `prototype`): ownKeys drops "prototype", the
  // apply trap forwards with the caller's `this`, and the original closure stays intact. name/length
  // are re-applied by markNative on the proxy (configurable on the arrow target).
  function nativeShape(fn) {
    if (!fn || !Object.prototype.hasOwnProperty.call(fn, "prototype")) return fn;
    try {
      // The shorthand-method target has no own `prototype` and is non-constructable, exactly like a
      // native IDL method; hiding the wrapped function's non-configurable `prototype` through the
      // descriptor/ownKeys traps is allowed because the *target* lacks the property.
      const methodHolder = { lcNative() {} };
      return new Proxy(methodHolder.lcNative, {
        apply(target, thisArg, args) {
          return Reflect.apply(fn, thisArg, args);
        },
        get(target, prop, receiver) {
          if (prop === "prototype") return undefined;
          return Reflect.get(fn, prop, receiver);
        },
        getOwnPropertyDescriptor(target, prop) {
          if (prop === "prototype") return undefined;
          const desc = Object.getOwnPropertyDescriptor(fn, prop);
          if (desc) desc.configurable = true;
          return desc;
        },
        has(target, prop) {
          if (prop === "prototype") return false;
          return Reflect.has(fn, prop);
        },
        ownKeys() {
          return Reflect.ownKeys(fn).filter(key => key !== "prototype");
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

  // ---------------------------------------------------------------- patch integrity
  if (settings.patchIntegrity !== false) {
    const toStringWrapper = markNative(function toString() {
      if (PATCHED.has(this)) return PATCHED.get(this);
      return ORIGINAL_TO_STRING.call(this);
    }, "toString", 0);
    define(Function.prototype, "toString", {
      value: toStringWrapper,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  // ---------------------------------------------------------------- navigator.webdriver
  if (settings.webdriver !== false) {
    accessor(Navigator.prototype, "webdriver", function webdriver() {
      return false;
    });
  }

  // ---------------------------------------------------------------- window.chrome
  function installChromeObject() {
    let chromeObject = typeof window.chrome === "object" && window.chrome !== null ? window.chrome : null;
    if (!chromeObject) {
      chromeObject = {};
      define(window, "chrome", { value: chromeObject, writable: true, enumerable: true, configurable: true });
    }
    if (!chromeObject.app) {
      define(chromeObject, "app", {
        value: {
          isInstalled: false,
          InstallState: { DISABLED: "disabled", INSTALLED: "installed", NOT_INSTALLED: "not_installed" },
          RunningState: { CANNOT_RUN: "cannot_run", READY_TO_RUN: "ready_to_run", RUNNING: "running" },
          getDetails: markNative(function getDetails() {
            return null;
          }, "getDetails", 0),
          getIsInstalled: markNative(function getIsInstalled() {
            return false;
          }, "getIsInstalled", 0),
          installState: markNative(function installState(callback) {
            if (typeof callback === "function") callback("not_installed");
          }, "installState", 1),
          runningState: markNative(function runningState() {
            return "cannot_run";
          }, "runningState", 0),
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (!chromeObject.csi) {
      define(chromeObject, "csi", {
        value: markNative(function csi() {
          return {
            onloadT: Date.now(),
            startE: Date.now(),
            pageT: Math.round(performance.now()),
            tran: 15,
          };
        }, "csi", 0),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (!chromeObject.loadTimes) {
      define(chromeObject, "loadTimes", {
        value: markNative(function loadTimes() {
          const timing = (performance.getEntriesByType && performance.getEntriesByType("navigation")[0]) || null;
          const requestTime = timing && typeof timing.requestStart === "number" ? timing.requestStart / 1000 : 0;
          return {
            requestTime,
            startLoadTime: requestTime,
            commitLoadTime: requestTime,
            finishDocumentLoadTime: requestTime,
            finishLoadTime: requestTime,
            firstPaintTime: requestTime,
            firstPaintAfterLoadTime: 0,
            navigationType: "Other",
            wasFetchedViaSpdy: true,
            wasNpnNegotiated: true,
            npnNegotiatedProtocol: "h2",
            wasAlternateProtocolAvailable: false,
            connectionInfo: "h2",
          };
        }, "loadTimes", 0),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (settings.chromeRuntime !== false && !chromeObject.runtime) {
      const noopEvent = () => ({
        addListener: markNative(function addListener() {}, "addListener", 1),
        removeListener: markNative(function removeListener() {}, "removeListener", 1),
        hasListener: markNative(function hasListener() { return false; }, "hasListener", 1),
        hasListeners: markNative(function hasListeners() { return false; }, "hasListeners", 0),
      });
      const runtime = {
        OnInstalledReason: { CHROME_UPDATE: "chrome_update", INSTALL: "install", SHARED_MODULE_UPDATE: "shared_module_update", UPDATE: "update" },
        OnRestartRequiredReason: { APP_UPDATE: "app_update", OS_UPDATE: "os_update", PERIODIC: "periodic" },
        PlatformArch: { ARM: "arm", ARM64: "arm64", MIPS: "mips", MIPS64: "mips64", X86_32: "x86-32", X86_64: "x86-64" },
        PlatformOs: { ANDROID: "android", CROS: "cros", LINUX: "linux", MAC: "mac", OPENBSD: "openbsd", WIN: "win" },
        RequestUpdateCheckStatus: { NO_UPDATE: "no_update", THROTTLED: "throttled", UPDATE_AVAILABLE: "update_available" },
        connect: markNative(function connect() {
          return {
            onDisconnect: noopEvent(),
            onMessage: noopEvent(),
            postMessage: markNative(function postMessage() {}, "postMessage", 1),
            disconnect: markNative(function disconnect() {}, "disconnect", 0),
            name: "",
            sender: undefined,
          };
        }, "connect", 1),
        sendMessage: markNative(function sendMessage() {}, "sendMessage", 2),
        getManifest: markNative(function getManifest() {
          return null;
        }, "getManifest", 0),
        getURL: markNative(function getURL(path) {
          return "";
        }, "getURL", 1),
        id: undefined,
      };
      define(chromeObject, "runtime", { value: runtime, writable: true, enumerable: true, configurable: true });
    }
  }
  if (settings.chrome !== false || settings.chromeRuntime !== false) installChromeObject();

  // ---------------------------------------------------------------- plugins / mimeTypes
  if (settings.plugins !== false) {
    const mimeDefs = [
      { type: "application/pdf", suffixes: "pdf", description: "Portable Document Format" },
      { type: "text/pdf", suffixes: "pdf", description: "Portable Document Format" },
    ];
    const names = (cfg.plugins && cfg.plugins.length ? cfg.plugins : ["PDF Viewer"]).slice(0, 8);

    function writeCollection(target, items) {
      for (let index = 0; index < items.length; index++) {
        define(target, String(index), { value: items[index], enumerable: true, configurable: true });
      }
      define(target, "length", { value: items.length, enumerable: false, configurable: true });
      define(target, "item", {
        value: markNative(function item(index) {
          return items[index >>> 0] || null;
        }, "item", 1),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      define(target, "namedItem", {
        value: markNative(function namedItem(name) {
          const wanted = String(name).toLowerCase();
          for (const entry of items) {
            const key = entry.type || entry.name || "";
            if (String(key).toLowerCase() === wanted) return entry;
          }
          return null;
        }, "namedItem", 1),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    function makeMimeType(definition, plugin) {
      const mime = Object.create(MimeType.prototype);
      define(mime, "type", { value: definition.type, enumerable: true, configurable: true });
      define(mime, "suffixes", { value: definition.suffixes, enumerable: true, configurable: true });
      define(mime, "description", { value: definition.description, enumerable: true, configurable: true });
      accessor(mime, "enabledPlugin", function enabledPlugin() {
        return plugin;
      });
      return mime;
    }

    const plugins = [];
    const firstMimes = [];
    for (const name of names) {
      const plugin = Object.create(Plugin.prototype);
      const mimes = mimeDefs.map(definition => makeMimeType(definition, plugin));
      define(plugin, "name", { value: name, enumerable: true, configurable: true });
      define(plugin, "filename", { value: "internal-pdf-viewer", enumerable: true, configurable: true });
      define(plugin, "description", { value: "Portable Document Format", enumerable: true, configurable: true });
      writeCollection(plugin, mimes);
      plugins.push(plugin);
      if (firstMimes.length === 0) firstMimes.push(...mimes);
    }

    const pluginArray = Object.create(PluginArray.prototype);
    writeCollection(pluginArray, plugins);
    define(pluginArray, "refresh", {
      value: markNative(function refresh() {}, "refresh", 0),
      writable: true,
      enumerable: true,
      configurable: true,
    });

    const mimeTypeArray = Object.create(MimeTypeArray.prototype);
    writeCollection(mimeTypeArray, firstMimes);

    accessor(Navigator.prototype, "plugins", function plugins() {
      return pluginArray;
    });
    accessor(Navigator.prototype, "mimeTypes", function mimeTypes() {
      return mimeTypeArray;
    });
  }

  // ---------------------------------------------------------------- notifications / permissions
  if (settings.permissions !== false) {
    const state = { notifications: cfg.notificationPermission || "default" };
    const known = new Set(["notifications"]);

    function makeStatus(value) {
      const status = Object.create(PermissionStatus.prototype);
      accessor(status, "state", function state() {
        return value;
      });
      return status;
    }

    // Notification.permission uses "default" where permissions.query uses "prompt"; keep the two views
    // in sync instead of exposing the raw query vocabulary.
    const asQueryState = value => (value === "default" ? "prompt" : value);
    const asNotificationPermission = value => (value === "prompt" ? "default" : value);

    const originalQuery = typeof Permissions === "function" ? Permissions.prototype.query : null;
    if (originalQuery) {
      const queryWrapper = markNative(function query(descriptor) {
        const name = descriptor && descriptor.name;
        if (name && known.has(name)) return Promise.resolve(makeStatus(asQueryState(state[name])));
        return originalQuery.call(this, descriptor);
      }, "query", originalQuery.length);
      define(Permissions.prototype, "query", {
        value: queryWrapper,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    // Learn the real state once, so a context that was actually granted a permission reports it.
    try {
      if (originalQuery) {
        originalQuery
          .call(navigator.permissions, { name: "notifications" })
          .then(status => {
            if (status && typeof status.state === "string") state.notifications = asNotificationPermission(status.state);
          })
          .catch(() => {});
      }
    } catch (error) {
      /* permissions object unavailable */
    }

    if (typeof Notification === "function") {
      accessor(Notification, "permission", function permission() {
        return state.notifications;
      });
      wrapMethod(Notification, "requestPermission", original =>
        function requestPermission(callback) {
          let result;
          try {
            result = original.call(Notification, callback);
          } catch (error) {
            result = Promise.resolve(state.notifications);
          }
          return Promise.resolve(result).then(value => {
            if (typeof value === "string") state.notifications = value;
            return state.notifications;
          });
        }
      );
    }
  }

  // ---------------------------------------------------------------- WebRTC
  if (settings.webrtc !== false) {
    const RTC = window.RTCPeerConnection;
    const isPrivateV4 = address => {
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) return false;
      const parts = address.split(".").map(Number);
      if (parts.some(part => part > 255)) return false;
      const [a, b] = parts;
      return (
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        a === 0
      );
    };
    const isPrivateV6 = address => {
      const value = String(address).toLowerCase();
      return value === "::1" || value.startsWith("fe80") || value.startsWith("fc") || value.startsWith("fd") || value === "::";
    };
    const isPrivateAddress = address => isPrivateV4(address) || isPrivateV6(address);

    // Returns the candidate string to keep, or null to drop it.
    const scrubCandidate = candidate => {
      if (typeof candidate !== "string" || !candidate) return null;
      const parts = candidate.split(" ");
      const typIndex = parts.indexOf("typ");
      const type = typIndex > 0 ? parts[typIndex + 1] : "";
      const address = parts[4] || "";
      if ((type === "host" || type === "srflx" || type === "relay") && isPrivateAddress(address)) return null;
      return candidate;
    };
    const scrubSdp = sdp => {
      if (typeof sdp !== "string" || !sdp) return sdp;
      return sdp
        .split(/\r\n|\n/)
        .filter(line => {
          if (!line.startsWith("a=candidate:")) return true;
          const parts = line.split(" ");
          const address = parts[4] || parts[6] || "";
          return !isPrivateAddress(address);
        })
        .map(line => {
          if (!line.startsWith("c=IN IP4 ")) return line;
          const address = line.slice("c=IN IP4 ".length).trim();
          return isPrivateAddress(address) ? "c=IN IP4 0.0.0.0" : line;
        })
        .join("\r\n");
    };

    if (typeof RTC === "function") {
      // Keep the native EventTarget descriptor placement. Only RTC receivers are filtered; every other
      // EventTarget follows the original call unchanged.
      const NativeRTC = RTC;
      const iceWrappers = new WeakMap();
      const iceOriginals = new WeakMap();
      const wrapListener = listener => {
        const callable = typeof listener === "function";
        if (!callable && (!listener || typeof listener !== "object")) return listener;
        const existing = iceWrappers.get(listener);
        if (existing) return existing;
        const wrapped = markNative(function icecandidate(event) {
          if (event && event.candidate && scrubCandidate(event.candidate.candidate) === null) return undefined;
          if (callable) return listener.call(this, event);
          return typeof listener.handleEvent === "function" ? listener.handleEvent.call(listener, event) : undefined;
        }, "icecandidate", 1);
        iceWrappers.set(listener, wrapped);
        iceOriginals.set(wrapped, listener);
        return wrapped;
      };
      const nativeAdd = EventTarget.prototype.addEventListener;
      const nativeRemove = EventTarget.prototype.removeEventListener;
      const isRtc = instance => {
        try { return instance instanceof NativeRTC; } catch (error) { return false; }
      };
      define(EventTarget.prototype, "addEventListener", {
        value: markNative(function addEventListener(type, listener, ...rest) {
          if (type === "icecandidate" && isRtc(this)) return nativeAdd.call(this, type, wrapListener(listener), ...rest);
          return nativeAdd.call(this, type, listener, ...rest);
        }, "addEventListener", nativeAdd.length),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      define(EventTarget.prototype, "removeEventListener", {
        value: markNative(function removeEventListener(type, listener, ...rest) {
          const canMap = typeof listener === "function" || (listener && typeof listener === "object");
          const mapped = type === "icecandidate" && isRtc(this) && canMap ? iceWrappers.get(listener) || listener : listener;
          return nativeRemove.call(this, type, mapped, ...rest);
        }, "removeEventListener", nativeRemove.length),
        writable: true,
        enumerable: true,
        configurable: true,
      });
      for (const method of ["createOffer", "createAnswer"]) {
        wrapMethod(RTC.prototype, method, original =>
          function patched(description, ...rest) {
            const result = original.call(this, description, ...rest);
            if (result && typeof result.then === "function") {
              return result.then(value =>
                value && typeof value.sdp === "string" ? { ...value, sdp: scrubSdp(value.sdp) } : value
              );
            }
            return result;
          }
        );
      }
      wrapMethod(RTC.prototype, "setLocalDescription", original =>
        function setLocalDescription(description, ...rest) {
          if (description && typeof description.sdp === "string") {
            description = { ...description, sdp: scrubSdp(description.sdp) };
          }
          return original.call(this, description, ...rest);
        }
      );
      const descriptor = Object.getOwnPropertyDescriptor(RTC.prototype, "onicecandidate");
      if (descriptor && descriptor.get && descriptor.set) {
        define(RTC.prototype, "onicecandidate", {
          get: markNative(function onicecandidate() {
            const current = descriptor.get.call(this);
            return iceOriginals.get(current) || current;
          }, "get onicecandidate"),
          set: markNative(function onicecandidate(listener) {
            if (typeof listener !== "function") return descriptor.set.call(this, listener);
            return descriptor.set.call(this, wrapListener(listener));
          }, "set onicecandidate"),
          enumerable: true,
          configurable: true,
        });
      }
      // The proxy keeps the constructor shape (own `prototype`, statics, prototype.constructor).
      const rtcProtoPatched = new WeakSet();
      const rtcProxy = new Proxy(NativeRTC, {
        construct(target, args, newTarget) {
          return Reflect.construct(target, args, newTarget === rtcProxy ? target : newTarget);
        },
        get(target, prop, receiver) {
          if (prop === "prototype") {
            const proto = Reflect.get(target, prop, receiver);
            if (proto && typeof proto === "object" && !rtcProtoPatched.has(proto)) {
              rtcProtoPatched.add(proto);
              try {
                Object.defineProperty(proto, "constructor", { value: rtcProxy, writable: true, enumerable: false, configurable: true });
              } catch (error) {
                /* frozen prototype */
              }
            }
            return proto;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      PATCHED.set(rtcProxy, "function RTCPeerConnection() { [native code] }");
      try {
        Object.defineProperty(rtcProxy, "name", { value: "RTCPeerConnection", configurable: true });
        Object.defineProperty(rtcProxy, "length", { value: NativeRTC.length, configurable: true });
      } catch (error) {
        /* frozen */
      }
      define(window, "RTCPeerConnection", { value: rtcProxy, writable: true, enumerable: false, configurable: true });
    }
  }

  // ---------------------------------------------------------------- navigator.userAgentData
  if (settings.userAgentData !== false && cfg.uaMetadata) {
    const meta = cfg.uaMetadata;
    const brandList = Array.isArray(meta.brands) ? meta.brands : [];
    const brandObjects = () => brandList.map(entry => ({ brand: entry[0], version: entry[1] }));
    const highEntropy = values => {
      const merged = { ...values };
      merged.brands = brandObjects();
      merged.platform = String(meta.platform || (values && values.platform) || "");
      if (meta.platformVersion) merged.platformVersion = meta.platformVersion;
      if (meta.uaFullVersion) merged.uaFullVersion = meta.uaFullVersion;
      // Real Chrome fills fullVersionList and formFactors here; leaving them empty next to a claimed
      // full version is itself a detectable contradiction.
      if (Array.isArray(meta.fullVersionList) && meta.fullVersionList.length > 0) {
        merged.fullVersionList = meta.fullVersionList.map(entry => ({ brand: entry[0], version: entry[1] }));
      }
      if (Array.isArray(meta.formFactors)) merged.formFactors = meta.formFactors.slice();
      merged.mobile = Boolean(meta.mobile);
      merged.architecture = meta.architecture || (values && values.architecture) || "x86";
      merged.bitness = meta.bitness || (values && values.bitness) || "64";
      merged.model = "";
      merged.wow64 = false;
      return merged;
    };

    let target = navigator.userAgentData || null;
    // The headless shell omits userAgentData; a secure-context browser has it, so synthesise it there.
    const synthetic = !target && window.isSecureContext && brandList.length > 0;
    if (synthetic) {
      target = {};
      define(navigator, "userAgentData", { value: target, enumerable: true, configurable: true });
    }
    const holder = synthetic ? target : target && Object.getPrototypeOf(target);
    if (target && holder && brandList.length) {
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
            return Promise.resolve(original.call(this, hints)).then(highEntropy);
          }
        );
      }
    }
  }

  // ---------------------------------------------------------------- headless-only hardware surfaces
  if (settings.deviceHints !== false) {
    if (typeof cfg.deviceMemory === "number" && typeof navigator.deviceMemory !== "number") {
      accessor(Navigator.prototype, "deviceMemory", function deviceMemory() {
        return cfg.deviceMemory;
      });
    }
    if (typeof cfg.hardwareConcurrency === "number" && !(navigator.hardwareConcurrency > 0)) {
      accessor(Navigator.prototype, "hardwareConcurrency", function hardwareConcurrency() {
        return cfg.hardwareConcurrency;
      });
    }
    // A browser that ships the PDF plugin set but reports pdfViewerEnabled === false is a contradiction.
    if (settings.plugins !== false) {
      accessor(Navigator.prototype, "pdfViewerEnabled", function pdfViewerEnabled() {
        return true;
      });
    }
    // Native NetworkInformation/BatteryManager/MemoryInfo expose prototype accessors and keep the
    // instance's own property list empty; mirror that shape instead of own data properties.
    const prototypeAccessors = (proto, values) => {
      for (const key of Object.keys(values)) {
        const value = values[key];
        if (!Object.getOwnPropertyDescriptor(proto, key)) {
          accessor(proto, key, function getter() {
            return value;
          });
        }
      }
    };
    const eventHandlers = new WeakMap();
    const prototypeEventHandlers = (proto, keys) => {
      for (const key of keys) {
        if (Object.getOwnPropertyDescriptor(proto, key)) continue;
        define(proto, key, {
          get: markNative(function getter() {
            const state = eventHandlers.get(this);
            return state && typeof state[key] === "function" ? state[key] : null;
          }, "get " + key),
          set: markNative(function setter(value) {
            const state = eventHandlers.get(this) || {};
            state[key] = typeof value === "function" ? value : null;
            eventHandlers.set(this, state);
          }, "set " + key),
          enumerable: true,
          configurable: true,
        });
      }
    };
    if (!("connection" in Navigator.prototype) || navigator.connection == null) {
      const connectionProto =
        typeof NetworkInformation === "function"
          ? NetworkInformation.prototype
          : Object.create(typeof EventTarget === "function" ? EventTarget.prototype : Object.prototype);
      const networkInformation = Object.create(connectionProto);
      prototypeAccessors(connectionProto, {
        effectiveType: "4g",
        rtt: 50,
        downlink: 10,
        downlinkMax: Infinity,
        saveData: false,
        type: "wifi",
      });
      prototypeEventHandlers(connectionProto, ["onchange"]);
      accessor(Navigator.prototype, "connection", function connection() {
        return networkInformation;
      });
    }
    if (typeof navigator.getBattery !== "function") {
      const batteryProto =
        typeof BatteryManager === "function"
          ? BatteryManager.prototype
          : Object.create(typeof EventTarget === "function" ? EventTarget.prototype : Object.prototype);
      const battery = Object.create(batteryProto);
      prototypeAccessors(batteryProto, {
        charging: true,
        chargingTime: 0,
        dischargingTime: Infinity,
        level: 1,
      });
      prototypeEventHandlers(batteryProto, ["onchargingchange", "onlevelchange"]);
      define(Navigator.prototype, "getBattery", {
        value: markNative(function getBattery() {
          return Promise.resolve(battery);
        }, "getBattery", 0),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (typeof performance !== "undefined" && performance.memory === undefined) {
      const heapLimit = 4294705152;
      const memoryProto = typeof MemoryInfo === "function" ? MemoryInfo.prototype : Object.create(Object.prototype);
      const memoryInfo = Object.create(memoryProto);
      prototypeAccessors(memoryProto, {
        jsHeapSizeLimit: heapLimit,
        totalJSHeapSize: 35651584,
        usedJSHeapSize: 23068672,
      });
      const memoryTarget =
        typeof Performance !== "undefined" && Object.getOwnPropertyDescriptor(Performance.prototype, "memory")
          ? Performance.prototype
          : performance;
      define(memoryTarget, "memory", {
        get: markNative(function memory() {
          return memoryInfo;
        }, "get memory"),
        enumerable: true,
        configurable: true,
      });
    }
    // A real window has browser chrome around the viewport; the headless shell reports outer === inner.
    // Native outerWidth/outerHeight are own window accessors (not on Window.prototype); keep that shape
    // and share one getter pair so both descriptor probes agree.
    if (cfg.headless) {
      const chromeHeight = 87;
      accessor(window, "outerWidth", function outerWidth() {
        return window.innerWidth;
      });
      accessor(window, "outerHeight", function outerHeight() {
        return window.innerHeight + chromeHeight;
      });
    }
    if (typeof Screen === "function") {
      // Read the descriptor, not Screen.prototype.availLeft: a native accessor read on the prototype
      // itself throws "Illegal invocation".
      const hasOwnAccessor = prop => Boolean(Object.getOwnPropertyDescriptor(Screen.prototype, prop));
      if (!hasOwnAccessor("availLeft")) {
        accessor(Screen.prototype, "availLeft", function availLeft() {
          return 0;
        });
      }
      if (!hasOwnAccessor("availTop")) {
        accessor(Screen.prototype, "availTop", function availTop() {
          return 0;
        });
      }
    }
    if (typeof ScreenOrientation === "function" && typeof screen !== "undefined" && screen.orientation) {
      accessor(ScreenOrientation.prototype, "type", function type() {
        return screen.width >= screen.height ? "landscape-primary" : "portrait-primary";
      });
      accessor(ScreenOrientation.prototype, "angle", function angle() {
        return 0;
      });
    }
  }

  // ---------------------------------------------------------------- media devices
  if (settings.mediaDevices !== false && typeof MediaDevices === "function") {
    let mediaDevices = navigator.mediaDevices;
    if (!mediaDevices && window.isSecureContext) {
      mediaDevices = Object.create(MediaDevices.prototype);
      define(navigator, "mediaDevices", { value: mediaDevices, enumerable: true, configurable: true });
    }
    if (mediaDevices && typeof mediaDevices.enumerateDevices === "function") {
      const seed = (cfg.deviceSeed >>> 0) || 1;
      const hash = text => {
        let first = seed >>> 0;
        let second = (seed ^ 0x9e3779b9) >>> 0;
        for (let index = 0; index < text.length; index++) {
          const code = text.charCodeAt(index);
          first = Math.imul(first ^ code, 16777619) >>> 0;
          second = Math.imul(second + code, 2246822519) >>> 0;
        }
        const hex = value => ("00000000" + value.toString(16)).slice(-8);
        return (
          hex(first) +
          hex(second) +
          hex(first ^ 0x5bf03635) +
          hex(second ^ 0x27d4eb2f) +
          hex(Math.imul(first, 2654435761) >>> 0) +
          hex(Math.imul(second, 2246822519) >>> 0) +
          hex(first ^ second) +
          hex((first + second) >>> 0)
        );
      };
      const infoProto = typeof MediaDeviceInfo === "function" ? MediaDeviceInfo.prototype : Object.prototype;
      const devices = ["audioinput", "audiooutput", "videoinput"].map(kind => {
        const device = Object.create(infoProto);
        // The native prototype getters read internal slots and throw on a synthetic receiver, so the
        // values must live on the instance; use own accessors (not data properties) to keep the
        // descriptor kind aligned with the IDL.
        const deviceValues = { deviceId: hash(kind), groupId: hash(kind + "|group"), kind, label: "" };
        for (const key of Object.keys(deviceValues)) {
          const value = deviceValues[key];
          accessor(device, key, function getter() {
            return value;
          });
        }
        define(device, "toJSON", {
          value: markNative(function toJSON() {
            return { deviceId: this.deviceId, groupId: this.groupId, kind: this.kind, label: this.label };
          }, "toJSON", 0),
          writable: true,
          enumerable: true,
          configurable: true,
        });
        return device;
      });
      wrapMethod(MediaDevices.prototype, "enumerateDevices", () =>
        function enumerateDevices() {
          return Promise.resolve(devices.slice());
        }
      );

      // A shell build has no capture devices, so getUserMedia rejects with NotFoundError while the device
      // list shows devices. Only replace that rejection: a real stream (and real permission denials) still
      // reaches the page unchanged, otherwise the page gets a structurally valid stream.
      if (typeof MediaStream === "function" && typeof MediaStreamTrack === "function") {
        const trackProto = MediaStreamTrack.prototype;
        const streamProto = MediaStream.prototype;
        // Track state lives in a closure, not in writable own properties. stop() ends the track and
        // updates the owning stream; per the Media Capture spec it deliberately does not fire "ended".
        const trackStates = new WeakMap();
        const streamStates = new WeakMap();
        // Object.create(MediaStreamTrack.prototype) has the IDL shape but no EventTarget internal
        // slots, so native addEventListener/dispatchEvent throw "Illegal invocation". Back each
        // synthetic object with a real EventTarget and forward the three event methods to it.
        const eventBackers = new WeakMap();
        const installEventTarget = object => {
          const backing = typeof EventTarget === "function" ? new EventTarget() : null;
          if (!backing) return;
          eventBackers.set(object, backing);
          for (const method of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
            const native = EventTarget.prototype[method];
            define(object, method, {
              value: markNative(function eventMethod(...args) {
                const target = eventBackers.get(this);
                if (!target) return undefined;
                return native.apply(target, args);
              }, method, native.length),
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
        };
        let cloneCounter = 0;
        const makeTrack = (kind, index) => {
          const track = Object.create(trackProto);
          installEventTarget(track);
          const state = { readyState: "live", enabled: true, contentHint: "", onended: null, stream: null };
          trackStates.set(track, state);
          const trackAccessor = (prop, read, write) => {
            define(track, prop, {
              get: markNative(function getter() {
                return read(trackStates.get(this) || state);
              }, "get " + prop),
              set: write
                ? markNative(function setter(value) {
                    write(trackStates.get(this) || state, value);
                  }, "set " + prop)
                : undefined,
              enumerable: true,
              configurable: true,
            });
          };
          // MediaStreamTrack.kind is "audio"/"video" (the device-list "audioinput"/"videoinput"
          // vocabulary belongs to MediaDeviceInfo, not to tracks).
          trackAccessor("kind", () => kind);
          trackAccessor("id", () => hash(kind + "|track|" + index));
          trackAccessor("label", () => "");
          trackAccessor("muted", () => false);
          trackAccessor("readyState", s => s.readyState);
          trackAccessor("enabled", s => s.enabled, (s, v) => { s.enabled = Boolean(v); });
          trackAccessor("contentHint", s => s.contentHint, (s, v) => { s.contentHint = String(v); });
          trackAccessor("onended", s => s.onended, (s, v) => { s.onended = typeof v === "function" ? v : null; });
          define(track, "getSettings", {
            value: markNative(function getSettings() {
              return kind === "video" ? { width: 640, height: 480, frameRate: 30 } : { sampleRate: 48000, channelCount: 1 };
            }, "getSettings", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(track, "getConstraints", {
            value: markNative(function getConstraints() {
              return {};
            }, "getConstraints", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(track, "applyConstraints", {
            value: markNative(function applyConstraints() {
              return Promise.resolve();
            }, "applyConstraints", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(track, "stop", {
            value: markNative(function stop() {
              const own = trackStates.get(this);
              if (!own || own.readyState === "ended") return;
              own.readyState = "ended";
              const owner = own.stream;
              if (owner) {
                const ownerState = streamStates.get(owner);
                if (ownerState && ownerState.tracks.every(entry => (trackStates.get(entry) || {}).readyState === "ended")) {
                  ownerState.active = false;
                  try { owner.dispatchEvent(typeof Event === "function" ? new Event("inactive") : { type: "inactive" }); } catch (error) { /* synthetic */ }
                }
              }
            }, "stop", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(track, "clone", {
            value: markNative(function clone() {
              const own = trackStates.get(this);
              if (own && own.readyState === "ended") {
                throw typeof DOMException === "function" ? new DOMException("The track is ended.", "InvalidStateError") : new Error("The track is ended.");
              }
              return makeTrack(kind, "track-clone|" + (cloneCounter += 1));
            }, "clone", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          return track;
        };
        let streamCounter = 0;
        const makeStream = (constraints, initialTracks = null) => {
          const wanted = constraints || {};
          const tracks = initialTracks ? initialTracks.slice() : [];
          if (!initialTracks) {
            if (wanted.audio) tracks.push(makeTrack("audio", 0));
            if (wanted.video) tracks.push(makeTrack("video", 0));
            if (tracks.length === 0) tracks.push(makeTrack("audio", 0), makeTrack("video", 0));
          }
          const stream = Object.create(streamProto);
          installEventTarget(stream);
          const streamState = { active: true, tracks, onaddtrack: null, onremovetrack: null };
          streamStates.set(stream, streamState);
          for (const track of tracks) {
            const state = trackStates.get(track);
            if (state) state.stream = stream;
          }
          const streamId = hash("stream|" + (streamCounter += 1));
          const streamAccessor = (prop, read, write) => {
            define(stream, prop, {
              get: markNative(function getter() {
                return read(streamStates.get(this) || streamState);
              }, "get " + prop),
              set: write
                ? markNative(function setter(value) {
                    write(streamStates.get(this) || streamState, value);
                  }, "set " + prop)
                : undefined,
              enumerable: true,
              configurable: true,
            });
          };
          streamAccessor("id", () => streamId);
          streamAccessor("active", s => s.active);
          streamAccessor("onaddtrack", s => s.onaddtrack, (s, v) => { s.onaddtrack = typeof v === "function" ? v : null; });
          streamAccessor("onremovetrack", s => s.onremovetrack, (s, v) => { s.onremovetrack = typeof v === "function" ? v : null; });
          define(stream, "getTracks", {
            value: markNative(function getTracks() {
              return tracks.slice();
            }, "getTracks", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "getAudioTracks", {
            value: markNative(function getAudioTracks() {
              return tracks.filter(track => track.kind === "audio");
            }, "getAudioTracks", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "getVideoTracks", {
            value: markNative(function getVideoTracks() {
              return tracks.filter(track => track.kind === "video");
            }, "getVideoTracks", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "getTrackById", {
            value: markNative(function getTrackById(id) {
              return tracks.find(track => track.id === id) || null;
            }, "getTrackById", 1),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "addTrack", {
            value: markNative(function addTrack(track) {
              if (!tracks.includes(track)) {
                tracks.push(track);
                const state = trackStates.get(track);
                if (state) state.stream = this;
                (streamStates.get(this) || streamState).active = tracks.some(
                  entry => (trackStates.get(entry) || {}).readyState !== "ended"
                );
              }
            }, "addTrack", 1),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "removeTrack", {
            value: markNative(function removeTrack(track) {
              const at = tracks.indexOf(track);
              if (at < 0) return;
              tracks.splice(at, 1);
              const state = trackStates.get(track);
              if (state && state.stream === this) state.stream = null;
              (streamStates.get(this) || streamState).active = tracks.some(
                entry => (trackStates.get(entry) || {}).readyState !== "ended"
              );
            }, "removeTrack", 1),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "clone", {
            value: markNative(function clone() {
              const copiedTracks = tracks.map(track => makeTrack(track.kind, "stream-clone|" + (cloneCounter += 1)));
              return makeStream(null, copiedTracks);
            }, "clone", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          return stream;
        };
        const granted = new Set(
          (Array.isArray(cfg.grantedPermissions) ? cfg.grantedPermissions : []).map(entry => String(entry).split(":")[0])
        );
        // Decide per requested kind: granting the microphone must not turn a real camera denial into
        // a fake video stream. NotFoundError (no capture hardware in the shell) always falls back;
        // NotAllowedError/NotReadableError only when every requested kind was actually granted.
        const requestedKinds = constraints => {
          const wanted = constraints || {};
          const kinds = [];
          if (wanted.audio) kinds.push("microphone");
          if (wanted.video) kinds.push("camera");
          if (kinds.length === 0) kinds.push("microphone", "camera");
          return kinds;
        };
        wrapMethod(MediaDevices.prototype, "getUserMedia", original =>
          function getUserMedia(constraints) {
            const kinds = requestedKinds(constraints);
            const allGranted = kinds.every(kind => granted.has(kind));
            const fallback = error => {
              const name = error && error.name;
              // No capture hardware at all, or the context granted every requested kind but the shell
              // still refuses: hand back a structurally valid stream instead of a dead promise. A real
              // denial for an ungranted kind reaches the page unchanged.
              if (name === "NotFoundError" || (allGranted && (name === "NotAllowedError" || name === "NotReadableError"))) {
                return makeStream(constraints);
              }
              throw error;
            };
            let result;
            try {
              result = original.call(this, constraints);
            } catch (error) {
              return Promise.resolve(fallback(error));
            }
            const native = Promise.resolve(result).then(
              value => ({ kind: "ok", value }),
              error => ({ kind: "error", error })
            );
            // The shell has no media service, so the native promise can stay pending forever. Only with
            // every requested kind granted is a timeout taken as "no capture hardware" and answered with
            // the fake stream; otherwise the real (pending) prompt behaviour is kept. NotFoundError still
            // falls back on the ungranted path so the device list and getUserMedia stay consistent.
            if (!allGranted) return native.then(outcome => {
              if (outcome.kind === "ok") return outcome.value;
              if (outcome.error && outcome.error.name === "NotFoundError") return makeStream(constraints);
              throw outcome.error;
            });
            const timer = new Promise(resolve => setTimeout(() => resolve({ kind: "timeout" }), 2500));
            return Promise.race([native, timer]).then(outcome => {
              if (outcome.kind === "ok") return outcome.value;
              if (outcome.kind === "error") return fallback(outcome.error);
              return makeStream(constraints);
            });
          }
        );
      }
    }
  }

  // ---------------------------------------------------------------- automation leftovers
  if (settings.artifacts !== false) {
    const windowLeftovers = [
      "callPhantom",
      "_phantom",
      "__nightmare",
      "__selenium_unwrapped",
      "__selenium_evaluate",
      "__webdriver_evaluate",
      "__webdriver_script_function",
      "__webdriver_script_func",
      "__webdriver_unwrapped",
      "__driver_evaluate",
      "__driver_unwrapped",
      "__fxdriver_evaluate",
      "__fxdriver_unwrapped",
      "__lastWatirAlert",
      "__lastWatirConfirm",
      "__lastWatirPrompt",
      "_Selenium_IDE_Recorder",
      "domAutomation",
      "domAutomationController",
      "__$webdriverAsyncExecutor",
    ];
    for (const name of windowLeftovers) {
      try {
        delete window[name];
      } catch (error) {
        /* non-configurable */
      }
    }
    try {
      for (const key of Object.getOwnPropertyNames(document)) {
        if (/^\$?cdc_/.test(key)) {
          try {
            delete document[key];
          } catch (error) {
            /* non-configurable */
          }
        }
      }
    } catch (error) {
      /* document closed */
    }
    try {
      delete document.$chrome_asyncScriptInfo;
    } catch (error) {
      /* cratered */
    }
  }

  // ---------------------------------------------------------------- workers
  if (settings.workers !== false && typeof Worker === "function" && typeof Blob === "function" && typeof URL === "function") {
    const workerConfig = {
      webdriver: settings.webdriver !== false,
      hardwareConcurrency: typeof cfg.hardwareConcurrency === "number" ? cfg.hardwareConcurrency : null,
      deviceMemory: typeof cfg.deviceMemory === "number" ? cfg.deviceMemory : null,
      platform: cfg.platform || null,
      languages: Array.isArray(cfg.languages) ? cfg.languages : null,
      userAgent: cfg.userAgent || null,
      webgl: cfg.webgl && cfg.webgl.vendor && cfg.webgl.renderer ? cfg.webgl : null,
    };

    function workerInit(workerCfg) {
      const PATCHED = new WeakMap();
      const ORIGINAL_TO_STRING = Function.prototype.toString;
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
              return Reflect.get(fn, prop, receiver);
            },
            getOwnPropertyDescriptor(target, prop) {
              if (prop === "prototype") return undefined;
              const desc = Object.getOwnPropertyDescriptor(fn, prop);
              if (desc) desc.configurable = true;
              return desc;
            },
            has(target, prop) {
              if (prop === "prototype") return false;
              return Reflect.has(fn, prop);
            },
            ownKeys() {
              return Reflect.ownKeys(fn).filter(key => key !== "prototype");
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
      function mark(fn, label, arity) {
        fn = nativeShape(fn);
        PATCHED.set(fn, "function " + label + "() { [native code] }");
        try {
          Object.defineProperty(fn, "name", { value: label, configurable: true });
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
        } catch (error) {
          /* frozen */
        }
      }
      function accessor(target, prop, getter) {
        define(target, prop, {
          get: mark(getter, "get " + prop),
          enumerable: true,
          configurable: true,
        });
      }
      const toStringWrapper = mark(function toString() {
        if (PATCHED.has(this)) return PATCHED.get(this);
        return ORIGINAL_TO_STRING.call(this);
      }, "toString", 0);
      define(Function.prototype, "toString", {
        value: toStringWrapper,
        writable: true,
        enumerable: false,
        configurable: true,
      });

      const nav = typeof WorkerNavigator === "function" ? WorkerNavigator.prototype : null;
      if (nav) {
        if (workerCfg.webdriver) {
          accessor(nav, "webdriver", function webdriver() {
            return false;
          });
        }
        if (typeof workerCfg.hardwareConcurrency === "number") {
          accessor(nav, "hardwareConcurrency", function hardwareConcurrency() {
            return workerCfg.hardwareConcurrency;
          });
        }
        if (typeof workerCfg.deviceMemory === "number") {
          accessor(nav, "deviceMemory", function deviceMemory() {
            return workerCfg.deviceMemory;
          });
        }
        if (workerCfg.platform) {
          accessor(nav, "platform", function platform() {
            return workerCfg.platform;
          });
        }
        if (workerCfg.userAgent) {
          accessor(nav, "userAgent", function userAgent() {
            return workerCfg.userAgent;
          });
        }
        if (Array.isArray(workerCfg.languages) && workerCfg.languages.length > 0) {
          const languageList = workerCfg.languages.slice();
          accessor(nav, "languages", function languages() {
            return languageList.slice();
          });
          accessor(nav, "language", function language() {
            return languageList[0];
          });
        }
      }
      if (workerCfg.webgl && workerCfg.webgl.vendor && workerCfg.webgl.renderer) {
        const UNMASKED_VENDOR = 0x9245;
        const UNMASKED_RENDERER = 0x9246;
        const DEBUG_EXT = "WEBGL_debug_renderer_info";
        const debugProto = {};
        define(debugProto, "UNMASKED_VENDOR_WEBGL", { value: UNMASKED_VENDOR, enumerable: true });
        define(debugProto, "UNMASKED_RENDERER_WEBGL", { value: UNMASKED_RENDERER, enumerable: true });
        function wrapWorkerMethod(target, prop, factory) {
          const original = target && target[prop];
          if (typeof original !== "function") return;
          const wrapper = factory(original);
          if (typeof wrapper !== "function") return;
          define(target, prop, {
            value: mark(wrapper, prop, original.length),
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        function patchWorkerWebGL(ctor) {
          if (typeof ctor !== "function" || !ctor.prototype) return;
          wrapWorkerMethod(ctor.prototype, "getParameter", original =>
            function getParameter(pname) {
              if (pname === UNMASKED_VENDOR) return workerCfg.webgl.vendor;
              if (pname === UNMASKED_RENDERER) return workerCfg.webgl.renderer;
              return original.call(this, pname);
            }
          );
          wrapWorkerMethod(ctor.prototype, "getExtension", original =>
            function getExtension(name) {
              const ext = original.call(this, name);
              if (ext || name !== DEBUG_EXT) return ext;
              return Object.create(debugProto);
            }
          );
          wrapWorkerMethod(ctor.prototype, "getSupportedExtensions", original =>
            function getSupportedExtensions() {
              const list = original.call(this);
              if (!Array.isArray(list)) return list;
              return list.includes(DEBUG_EXT) ? list : list.concat(DEBUG_EXT);
            }
          );
        }
        patchWorkerWebGL(typeof WebGLRenderingContext === "function" ? WebGLRenderingContext : null);
        patchWorkerWebGL(typeof WebGL2RenderingContext === "function" ? WebGL2RenderingContext : null);
      }
      // A worker started from a blob would expose blob: in self.location; report the real script URL.
      // Every WorkerLocation IDL attribute must be overridden: the inherited native getters read
      // internal slots and throw "Illegal invocation" on a synthetic receiver.
      if (workerCfg.href) {
        try {
          const parsed = new URL(workerCfg.href);
          const current = self.location;
          const spoof = Object.create(Object.getPrototypeOf(current));
          const fields = {
            href: parsed.href,
            protocol: parsed.protocol,
            host: parsed.host,
            hostname: parsed.hostname,
            port: parsed.port,
            pathname: parsed.pathname,
            search: parsed.search,
            hash: parsed.hash,
            origin: parsed.origin,
          };
          for (const key of Object.keys(fields)) {
            const value = fields[key];
            define(spoof, key, {
              get: mark(function locationField() {
                return value;
              }, "get " + key),
              enumerable: true,
              configurable: true,
            });
          }
          define(spoof, "toString", {
            value: mark(function toString() {
              return parsed.href;
            }, "toString", 0),
            writable: true,
            enumerable: false,
            configurable: true,
          });
          define(self, "location", {
            get: mark(function location() {
              return spoof;
            }, "get location"),
            enumerable: true,
            configurable: true,
          });
        } catch (error) {
          /* non-configurable location or unparseable href: keep the real one */
        }
      }
    }

    const NativeWorker = window.Worker;
    const preamble = absolute =>
      "(" + workerInit.toString() + ")(" + JSON.stringify({ ...workerConfig, href: absolute }) + ");";

    // ------------------------------------------------------------ blob sources and CSP
    // A worker's source is normally fetched with importScripts(). A page whose CSP grants
    // `worker-src blob:` but not `blob:` in script-src rejects a blob: import, and Cloudflare's
    // challenge pages are exactly that shape. Their widget builds `Worker(blob)` where the blob's
    // whole body is `importScripts("<second blob>")`, so wrapping a blob in another blob breaks it.
    // The blob text is therefore recorded while it is still an in-memory string (sync XHR to blob:
    // is itself subject to connect-src and may fail) and inlined instead of re-imported.
    const blobTexts = new WeakMap();
    const urlTexts = new Map();
    if (typeof Blob === "function") {
      const NativeBlob = window.Blob;
      const blobProxy = new Proxy(NativeBlob, {
        construct(target, args, newTarget) {
          const blob = Reflect.construct(target, args, newTarget === blobProxy ? target : newTarget);
          try {
            const parts = args[0];
            let text = null;
            if (typeof parts === "string") text = parts;
            else if (Array.isArray(parts)) {
              text = "";
              for (const part of parts) {
                if (typeof part === "string") text += part;
                else { text = null; break; }
              }
            }
            if (text !== null) blobTexts.set(blob, text);
          } catch (error) {
            /* exotic Blob subclass */
          }
          return blob;
        },
      });
      PATCHED.set(blobProxy, "function Blob() { [native code] }");
      try {
        Object.defineProperty(blobProxy, "name", { value: "Blob", configurable: true });
        Object.defineProperty(blobProxy, "length", { value: NativeBlob.length, configurable: true });
      } catch (error) {
        /* frozen */
      }
      define(window, "Blob", { value: blobProxy, writable: true, enumerable: false, configurable: true });
      wrapMethod(URL, "createObjectURL", original =>
        function createObjectURL(blob) {
          const url = original.call(this, blob);
          try {
            const text = blobTexts.get(blob);
            if (typeof text === "string") urlTexts.set(String(url), text);
          } catch (error) {
            /* unreadable */
          }
          return url;
        }
      );
    }
    const readWorkerText = absolute => {
      const recorded = urlTexts.get(String(absolute));
      if (typeof recorded === "string" && recorded.length > 0) return recorded;
      try {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", absolute, false);
        xhr.send(null);
        const text = xhr.responseText;
        if (typeof text === "string" && text.length > 0) return text;
      } catch (error) {
        /* unreadable blob/data URL: caller falls back */
      }
      return null;
    };
    const SINGLE_IMPORT = /^\s*importScripts\s*\(\s*(["'])([^"']+)\1\s*\)\s*;?\s*$/;
    // Follow `importScripts("<blob>")`-only chains to the innermost source so the wrapper never
    // re-imports a blob. Returns null when the text cannot be recovered.
    const inlineWorkerSource = absolute => {
      let url = String(absolute);
      for (let depth = 0; depth < 4; depth++) {
        const text = readWorkerText(url);
        if (text === null) return null;
        const chain = SINGLE_IMPORT.exec(text);
        if (!chain || !/^blob:/i.test(chain[2])) return text;
        url = chain[2];
      }
      return readWorkerText(url);
    };
    // Cross-origin frames (Cloudflare's Turnstile iframe among them) keep their workers untouched:
    // the widget resolves nested worker URLs from the script's own location, so a substituted blob
    // makes it fall back to an https: worker, which `worker-src blob:` blocks.
    const inTopDocument = () => {
      try {
        return typeof window !== "undefined" && window.top === window;
      } catch (error) {
        return false; // cross-origin access throws: we are inside a cross-origin frame
      }
    };
    const passThroughBlob = absolute =>
      /^blob:/i.test(absolute) && (!inTopDocument() || inlineWorkerSource(absolute) === null);
    // Surface an import failure through the worker error event, just as a native worker whose source
    // cannot be loaded would do. Blob URL revocation is delayed below so the import is not cut short.
    const buildWorkerSource = absolute =>
      inlineWorkerSource(absolute) !== null
        ? preamble(absolute) + "\n" + inlineWorkerSource(absolute)
        : preamble(absolute) +
          "try{importScripts(" +
          JSON.stringify(absolute) +
          ")}catch(error){setTimeout(function(){throw error},0)};";
    // Module workers have no importScripts: rely on top-level await so the patches land before the real
    // module is evaluated. Queued messages keep their ports/origin so transferables survive the replay.
    const buildModuleSource = absolute =>
      preamble(absolute) +
      "var lcQueue = [];" +
      "var lcCapture = function (event) { lcQueue.push(event); };" +
      "self.addEventListener(\"message\", lcCapture);" +
      "try{await import(" +
      JSON.stringify(absolute) +
      ");}finally{" +
      "self.removeEventListener(\"message\", lcCapture);" +
      "lcQueue.forEach(function (event) { self.dispatchEvent(new MessageEvent(\"message\", { data: event.data, origin: event.origin, lastEventId: event.lastEventId, source: event.source, ports: event.ports })); });" +
      "lcQueue = [];}";

    // A page may revoke an original blob URL immediately after `new Worker(url)`. Defer only those
    // revocations until the wrapper has had time to import the source; unrelated URL cleanup is untouched.
    const delayedRevokes = new Map();
    wrapMethod(URL, "revokeObjectURL", original =>
      function revokeObjectURL(url) {
        const value = String(url);
        if (!delayedRevokes.has(value)) return original.call(this, url);
        if (delayedRevokes.get(value) === null) {
          const timer = setTimeout(function releaseOriginalWorkerUrl() {
            delayedRevokes.delete(value);
            try { original.call(URL, value); } catch (error) { /* already gone */ }
          }, 30000);
          delayedRevokes.set(value, timer);
        }
        return undefined;
      }
    );

    const workerProtoPatched = new WeakSet();
    const workerProxy = new Proxy(NativeWorker, {
      construct(target, args, newTarget) {
        const [url, options] = args;
        const settingsForWorker = options || {};
        const isModule = settingsForWorker.type === "module";
        let absolute;
        try {
          absolute = new URL(String(url), typeof location !== "undefined" ? location.href : undefined).href;
        } catch (error) {
          return Reflect.construct(target, args, newTarget === workerProxy ? target : newTarget);
        }
        // These schemes can be imported by the wrapper. Other schemes keep native behavior.
        if (!/^(?:https?|blob|data):/i.test(absolute)) {
          return Reflect.construct(target, args, newTarget === workerProxy ? target : newTarget);
        }
        // Unrecoverable blob text and every worker inside a cross-origin frame are left exactly as
        // the page created them; see passThroughBlob.
        if (!isModule && passThroughBlob(absolute)) {
          if (!delayedRevokes.has(absolute)) delayedRevokes.set(absolute, null);
          return Reflect.construct(target, args, newTarget === workerProxy ? target : newTarget);
        }
        let blobUrl;
        try {
          const source = isModule ? buildModuleSource(absolute) : buildWorkerSource(absolute);
          blobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        } catch (error) {
          return Reflect.construct(target, args, newTarget === workerProxy ? target : newTarget);
        }
        let worker;
        try {
          if (/^blob:/i.test(absolute) && !delayedRevokes.has(absolute)) delayedRevokes.set(absolute, null);
          worker = Reflect.construct(target, [blobUrl, settingsForWorker], newTarget === workerProxy ? target : newTarget);
        } catch (error) {
          // CSP worker-src restrictions reject the blob: fall back to the original URL so the page
          // keeps a working (unpatched) worker instead of a dead constructor call.
          try { URL.revokeObjectURL(blobUrl); } catch (revokeError) { /* already gone */ }
          return Reflect.construct(target, args, newTarget === workerProxy ? target : newTarget);
        }
        setTimeout(function releaseWorkerUrl() {
          try {
            URL.revokeObjectURL(blobUrl);
          } catch (error) {
            /* already gone */
          }
        }, 30000);
        return worker;
      },
      get(target, prop, receiver) {
        if (prop === "prototype") {
          const proto = Reflect.get(target, prop, receiver);
          if (proto && typeof proto === "object" && !workerProtoPatched.has(proto)) {
            workerProtoPatched.add(proto);
            try {
              Object.defineProperty(proto, "constructor", { value: workerProxy, writable: true, enumerable: false, configurable: true });
            } catch (error) {
              /* frozen prototype */
            }
          }
          return proto;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    PATCHED.set(workerProxy, "function Worker() { [native code] }");
    try {
      Object.defineProperty(workerProxy, "name", { value: "Worker", configurable: true });
      Object.defineProperty(workerProxy, "length", { value: NativeWorker.length, configurable: true });
    } catch (error) {
      /* frozen */
    }
    define(window, "Worker", { value: workerProxy, writable: true, enumerable: false, configurable: true });
  }
}

/** The page-side init function as source text. The Python SDK vendors this exact string. */
export const STEALTH_INIT_SOURCE = stealthInit.toString();

/** Wrap the page-side init function into a self-contained script for addInitScript(). */
export function buildStealthScript(
  option,
  { permissions, userAgentData, headless, hardwareConcurrency, deviceMemory, deviceSeed, platform, languages, userAgent, webgl } = {}
) {
  if (!option) return null;
  const config = {
    settings: { ...option.settings },
    plugins: option.plugins,
    notificationPermission: notificationPermissionFrom(permissions),
    grantedPermissions: Array.isArray(permissions) ? permissions.slice() : [],
    uaMetadata: userAgentData || null,
    headless: Boolean(headless),
    hardwareConcurrency: typeof hardwareConcurrency === "number" ? hardwareConcurrency : null,
    deviceMemory: typeof deviceMemory === "number" ? deviceMemory : null,
    deviceSeed: typeof deviceSeed === "number" ? deviceSeed : 1,
    platform: platform || null,
    languages: Array.isArray(languages) ? languages.slice() : null,
    userAgent: userAgent || null,
    webgl: webgl && webgl.vendor && webgl.renderer ? { vendor: webgl.vendor, renderer: webgl.renderer } : null,
  };
  return "(" + stealthInit.toString() + ")(" + JSON.stringify(config) + ");";
}
