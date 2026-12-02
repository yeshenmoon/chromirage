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
      if (!Array.isArray(flag) || flag.length === 0 || !flag.every(name => typeof name === "string" && name.trim())) {
        throw new TypeError("stealth.plugins must be a non-empty array of plugin names");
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
    markNative(wrapper, prop, original.length);
    return define(target, prop, {
      value: wrapper,
      writable: true,
      enumerable: true,
      configurable: true,
    });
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
      const noopEvent = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; }, hasListeners() { return false; } });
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

      const wrapListener = listener => {
        if (typeof listener !== "function") return listener;
        if (listener.__lcIceWrap) return listener.__lcIceWrap;
        const wrapped = markNative(function icecandidate(event) {
          if (!event || !event.candidate) return listener.call(this, event);
          if (scrubCandidate(event.candidate.candidate) === null) return undefined;
          return listener.call(this, event);
        }, "icecandidate", 1);
        try {
          Object.defineProperty(listener, "__lcIceWrap", { value: wrapped, configurable: true });
        } catch (error) {
          /* frozen listener */
        }
        return wrapped;
      };
      wrapMethod(RTC.prototype, "addEventListener", original =>
        function addEventListener(type, listener, ...rest) {
          if (type === "icecandidate") return original.call(this, type, wrapListener(listener), ...rest);
          return original.call(this, type, listener, ...rest);
        }
      );
      const descriptor = Object.getOwnPropertyDescriptor(RTC.prototype, "onicecandidate");
      if (descriptor && descriptor.get && descriptor.set) {
        define(RTC.prototype, "onicecandidate", {
          get: markNative(descriptor.get, "get onicecandidate"),
          set: markNative(function onicecandidate(listener) {
            if (typeof listener !== "function") return descriptor.set.call(this, listener);
            const wrapped = wrapListener(listener);
            return descriptor.set.call(this, wrapped);
          }, "set onicecandidate"),
          enumerable: true,
          configurable: true,
        });
      }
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
    if (!("connection" in Navigator.prototype) || navigator.connection == null) {
      const connectionProto =
        typeof NetworkInformation === "function"
          ? NetworkInformation.prototype
          : typeof EventTarget === "function"
            ? EventTarget.prototype
            : Object.prototype;
      const networkInformation = Object.create(connectionProto);
      define(networkInformation, "effectiveType", { value: "4g", enumerable: true, configurable: true });
      define(networkInformation, "rtt", { value: 50, enumerable: true, configurable: true });
      define(networkInformation, "downlink", { value: 10, enumerable: true, configurable: true });
      define(networkInformation, "downlinkMax", { value: Infinity, enumerable: true, configurable: true });
      define(networkInformation, "saveData", { value: false, enumerable: true, configurable: true });
      define(networkInformation, "type", { value: "wifi", enumerable: true, configurable: true });
      define(networkInformation, "onchange", { value: null, writable: true, enumerable: true, configurable: true });
      accessor(Navigator.prototype, "connection", function connection() {
        return networkInformation;
      });
    }
    if (typeof navigator.getBattery !== "function") {
      const batteryProto =
        typeof BatteryManager === "function"
          ? BatteryManager.prototype
          : typeof EventTarget === "function"
            ? EventTarget.prototype
            : Object.prototype;
      const battery = Object.create(batteryProto);
      define(battery, "charging", { value: true, enumerable: true, configurable: true });
      define(battery, "chargingTime", { value: 0, enumerable: true, configurable: true });
      define(battery, "dischargingTime", { value: Infinity, enumerable: true, configurable: true });
      define(battery, "level", { value: 1, enumerable: true, configurable: true });
      define(battery, "onchargingchange", { value: null, writable: true, enumerable: true, configurable: true });
      define(battery, "onlevelchange", { value: null, writable: true, enumerable: true, configurable: true });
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
      define(performance, "memory", {
        value: {
          jsHeapSizeLimit: heapLimit,
          totalJSHeapSize: 35651584,
          usedJSHeapSize: 23068672,
        },
        enumerable: true,
        configurable: true,
      });
    }
    // A real window has browser chrome around the viewport; the headless shell reports outer === inner.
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
        define(device, "deviceId", { value: hash(kind), enumerable: true, configurable: true });
        define(device, "groupId", { value: hash(kind + "|group"), enumerable: true, configurable: true });
        define(device, "kind", { value: kind, enumerable: true, configurable: true });
        define(device, "label", { value: "", enumerable: true, configurable: true });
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
        const makeTrack = (kind, index) => {
          const track = Object.create(trackProto);
          define(track, "kind", { value: kind, enumerable: true, configurable: true });
          define(track, "id", { value: hash(kind + "|track|" + index), enumerable: true, configurable: true });
          define(track, "label", { value: "", enumerable: true, configurable: true });
          define(track, "enabled", { value: true, writable: true, enumerable: true, configurable: true });
          define(track, "muted", { value: false, enumerable: true, configurable: true });
          define(track, "readyState", { value: "live", enumerable: true, configurable: true });
          define(track, "contentHint", { value: "", writable: true, enumerable: true, configurable: true });
          define(track, "onended", { value: null, writable: true, enumerable: true, configurable: true });
          define(track, "getSettings", {
            value: markNative(function getSettings() {
              return kind === "videoinput" ? { width: 640, height: 480, frameRate: 30 } : { sampleRate: 48000, channelCount: 1 };
            }, "getSettings", 0),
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
              this.readyState = "ended";
            }, "stop", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(track, "clone", {
            value: markNative(function clone() {
              return makeTrack(kind, index + 1);
            }, "clone", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          return track;
        };
        const makeStream = constraints => {
          const wanted = constraints || {};
          const tracks = [];
          if (wanted.audio) tracks.push(makeTrack("audioinput", 0));
          if (wanted.video) tracks.push(makeTrack("videoinput", 0));
          if (tracks.length === 0) tracks.push(makeTrack("audioinput", 0), makeTrack("videoinput", 0));
          const stream = Object.create(streamProto);
          define(stream, "id", { value: hash("stream|" + tracks.length), enumerable: true, configurable: true });
          define(stream, "active", { value: true, enumerable: true, configurable: true });
          define(stream, "onaddtrack", { value: null, writable: true, enumerable: true, configurable: true });
          define(stream, "onremovetrack", { value: null, writable: true, enumerable: true, configurable: true });
          const byKind = kind => markNative(function tracks(kindFilter) {
            return tracksFiltered(kindFilter);
          }, kind === "audio" ? "getAudioTracks" : "getVideoTracks", 0);
          const tracksFiltered = kind => tracks.filter(track => track.kind === kind + "input");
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
              return tracks.filter(track => track.kind === "audioinput");
            }, "getAudioTracks", 0),
            writable: true,
            enumerable: true,
            configurable: true,
          });
          define(stream, "getVideoTracks", {
            value: markNative(function getVideoTracks() {
              return tracks.filter(track => track.kind === "videoinput");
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
          return stream;
        };
        const granted = new Set(
          (Array.isArray(cfg.grantedPermissions) ? cfg.grantedPermissions : []).map(entry => String(entry).split(":")[0])
        );
        const mediaGranted = granted.has("camera") || granted.has("microphone");
        wrapMethod(MediaDevices.prototype, "getUserMedia", original =>
          function getUserMedia(constraints) {
            const fallback = error => {
              const name = error && error.name;
              // No capture hardware at all, or the context granted the permission but the shell still
              // refuses: hand back a structurally valid stream instead of a dead promise.
              if (name === "NotFoundError" || (mediaGranted && (name === "NotAllowedError" || name === "NotReadableError"))) {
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
            // The shell has no media service, so the native promise can stay pending forever. Only with a
            // granted permission is a timeout taken as "no capture hardware" and answered with the fake
            // stream; otherwise the real (pending) prompt behaviour is kept.
            if (!mediaGranted) return native.then(outcome => {
              if (outcome.kind === "ok") return outcome.value;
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
    };

    function workerInit(workerCfg) {
      const PATCHED = new WeakMap();
      const ORIGINAL_TO_STRING = Function.prototype.toString;
      function mark(fn, label, arity) {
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
      // A worker started from a blob would expose blob: in self.location; report the real script URL.
      if (workerCfg.href) {
        try {
          const current = self.location;
          const spoof = Object.create(Object.getPrototypeOf(current));
          define(spoof, "href", { value: workerCfg.href, enumerable: true, configurable: true });
          define(spoof, "toString", {
            value: mark(function toString() {
              return workerCfg.href;
            }, "toString", 0),
            writable: true,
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
          /* non-configurable location */
        }
      }
    }

    const NativeWorker = window.Worker;
    const preamble = absolute =>
      "(" + workerInit.toString() + ")(" + JSON.stringify({ ...workerConfig, href: absolute }) + ");";
    const buildWorkerSource = absolute =>
      preamble(absolute) +
      "try{importScripts(" +
      JSON.stringify(absolute) +
      ")}catch(error){setTimeout(function(){throw error},0)};";
    // Module workers have no importScripts: rely on top-level await so the patches land before the real
    // module is evaluated.
    const buildModuleSource = absolute =>
      preamble(absolute) +
      "var lcQueue = [];" +
      "var lcCapture = function (event) { lcQueue.push(event); };" +
      "self.addEventListener(\"message\", lcCapture);" +
      "await import(" +
      JSON.stringify(absolute) +
      ");" +
      "self.removeEventListener(\"message\", lcCapture);" +
      "lcQueue.forEach(function (event) { self.dispatchEvent(new MessageEvent(\"message\", { data: event.data })); });" +
      "lcQueue = [];";

    const workerProxy = new Proxy(NativeWorker, {
      construct(target, args) {
        const [url, options] = args;
        const settingsForWorker = options || {};
        const isModule = settingsForWorker.type === "module";
        let absolute;
        try {
          absolute = new URL(String(url), typeof location !== "undefined" ? location.href : undefined).href;
        } catch (error) {
          return Reflect.construct(target, args);
        }
        let blobUrl;
        try {
          const source = isModule ? buildModuleSource(absolute) : buildWorkerSource(absolute);
          blobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        } catch (error) {
          return Reflect.construct(target, args);
        }
        const worker = Reflect.construct(target, [blobUrl, settingsForWorker]);
        setTimeout(function releaseWorkerUrl() {
          try {
            URL.revokeObjectURL(blobUrl);
          } catch (error) {
            /* already gone */
          }
        }, 30000);
        return worker;
      },
    });
    define(window, "Worker", { value: workerProxy, writable: true, enumerable: false, configurable: true });
  }
}

/** The page-side init function as source text. The Python SDK vendors this exact string. */
export const STEALTH_INIT_SOURCE = stealthInit.toString();

/** Wrap the page-side init function into a self-contained script for addInitScript(). */
export function buildStealthScript(
  option,
  { permissions, userAgentData, headless, hardwareConcurrency, deviceMemory, deviceSeed, platform, languages, userAgent } = {}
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
  };
  return "(" + stealthInit.toString() + ")(" + JSON.stringify(config) + ");";
}
