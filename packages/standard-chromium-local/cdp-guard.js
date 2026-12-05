// Opt-in reduction of the CDP / automation attack surface for the standard Playwright Chromium.
//
// This file is an independent, clean-room implementation. It was informed by the *ideas* in:
//   - Patchright (Apache-2.0), https://github.com/Kaliiiiiiiiii-Vinyzu/patchright
//     (its Runtime.enable / Console.enable / command-flag patch list)
//   - rebrowser-patches (MIT), https://github.com/rebrowser/rebrowser-patches
//     (Runtime.enable leak write-up, sourceURL / world-name leaks, webdriver launch flag)
// No source code from either project is copied, vendored or translated. Only the publicly described
// behaviour ("Runtime.enable enables console-argument serialization", "Chromium reports
// navigator.webdriver when AutomationControlled is not disabled") is re-implemented here.
//
// What this module can and cannot do is deliberately narrow:
//
//   CAN   add `--disable-blink-features=AutomationControlled` at launch, so navigator.webdriver is
//         false in the binary and no JavaScript accessor has to be installed (the accessor itself is
//         what CreepJS reports as a lie, see docs/OSS-SURVEY.md).
//   CAN   keep page-supplied `Error` objects out of CDP's console-argument serializer, which is the
//         signal used by the public `runtimeEnableLeak` test: with Runtime.enable on, Chrome calls
//         `Error.prepareStackTrace` and reads `error.name` while serializing a `console.*` argument.
//         A callable Proxy around each console method sanitizes those arguments before the event
//         leaves the renderer, and `Function.prototype.toString` still reports "[native code]".
//   CANNOT remove the `Runtime.enable` command itself. That lives in the Playwright driver, not in
//         page JavaScript. Doing it properly means patching Playwright (rebrowser-patches /
//         Patchright). This module reduces the observable *side effect* of the command; it does not
//         make the command disappear. Do not describe it as "Runtime.enable fixed".
//   CANNOT undo Playwright's other launch switches (`--disable-popup-blocking`,
//         `--disable-ipc-flooding-protection`, disabled third-party storage partitioning). Those are
//         also driver-level and are listed as residual leaks in docs/OSS-SURVEY.md.

const CDP_GUARD_ARG = "--disable-blink-features=AutomationControlled";

const CDP_GUARD_KEYS = Object.freeze(["console", "binaryWebdriver"]);

/**
 * Validate the `cdpGuard` launch option.
 *
 * - undefined / false / null -> null (off, launch arguments unchanged)
 * - true -> both layers on
 * - object -> { console, binaryWebdriver } with individual layers disabled by `false`
 */
export function resolveCdpGuardOption(value) {
  if (value === undefined || value === false || value === null) return null;
  if (value === true) return { enabled: true, console: true, binaryWebdriver: true };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("cdpGuard must be a boolean or an object with console / binaryWebdriver booleans");
  }
  for (const key of Object.keys(value)) {
    if (!CDP_GUARD_KEYS.includes(key)) {
      throw new TypeError(
        'cdpGuard: unsupported option "' + key + '". Supported: ' + CDP_GUARD_KEYS.join(", ") + "."
      );
    }
    if (typeof value[key] !== "boolean") {
      throw new TypeError("cdpGuard." + key + " must be a boolean");
    }
  }
  return {
    enabled: true,
    console: value.console !== false,
    binaryWebdriver: value.binaryWebdriver !== false,
  };
}

/**
 * The launch argument that hides navigator.webdriver in Chromium itself. Playwright 1.65 no longer
 * passes `--enable-automation`, but it does not pass this switch either, so headless Chromium still
 * reports `navigator.webdriver === true` until we add it.
 */
export function cdpGuardLaunchArgs() {
  return [CDP_GUARD_ARG];
}

/** Append the guard's launch switch without duplicating a switch the caller already provided. */
export function withCdpGuardArgs(launchPatch, option) {
  if (!option || !option.binaryWebdriver) return launchPatch;
  const args = Array.isArray(launchPatch?.args) ? launchPatch.args : [];
  const already = args.some(
    arg => typeof arg === "string" && arg.startsWith("--disable-blink-features") && arg.includes("AutomationControlled")
  );
  if (already) return launchPatch;
  return { ...launchPatch, args: [...args, CDP_GUARD_ARG] };
}

/**
 * Page-side source for `addInitScript()`. It runs before any page script.
 *
 * The console wrapper is a callable Proxy, not a patched function object: a page that calls
 * `Function.prototype.toString` on `console.debug` still gets `function () { [native code] }`, and
 * `Function.prototype.toString` itself is left untouched. The sanitizer never reads an accessor on
 * the argument; it copies only own data properties, so a `name` getter installed by a detector is
 * never invoked by our code either.
 */
function cdpGuardInit(config) {
  const NativeError = Error;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const reflectApply = Reflect.apply;
  const names = ["log", "debug", "info", "warn", "error", "trace"];

  // Playwright <= 1.58 published the names of every init script as `window.__pwInitScripts`.
  // Current versions no longer do, but deleting an absent property is free and keeps old engines clean.
  try {
    delete window.__pwInitScripts;
  } catch (error) {
    /* non-configurable or absent */
  }

  const sanitize = value => {
    if (value instanceof NativeError) {
      const name = getOwnPropertyDescriptor(value, "name");
      const message = getOwnPropertyDescriptor(value, "message");
      return {
        name: name && "value" in name && typeof name.value === "string" ? name.value : "Error",
        message: message && "value" in message && typeof message.value === "string" ? message.value : "",
        stack: "",
      };
    }
    if (Array.isArray(value) && value.some(item => item instanceof NativeError)) {
      return value.map(sanitize);
    }
    return value;
  };

  if (config.console) {
    for (const name of names) {
      const original = console[name];
      if (typeof original !== "function") continue;
      const descriptor = getOwnPropertyDescriptor(console, name);
      const wrapped = new Proxy(original, {
        apply(target, thisArg, args) {
          return reflectApply(target, console, args.map(sanitize));
        },
      });
      try {
        Object.defineProperty(console, name, {
          value: wrapped,
          writable: true,
          enumerable: descriptor ? Boolean(descriptor.enumerable) : true,
          configurable: true,
        });
      } catch (error) {
        /* frozen console: leave the original in place rather than failing the page */
      }
    }
  }
}

/** Build the init script for `addInitScript()`, or null when no page-side layer is enabled. */
export function buildCdpGuardScript(option) {
  if (!option) return null;
  return "(" + cdpGuardInit.toString() + ")(" + JSON.stringify({ console: option.console !== false }) + ");";
}

/** Small, credential-free summary for `browser.cdpGuardInfo()` / `context.cdpGuardInfo()`. */
export function describeCdpGuard(option) {
  if (!option) return null;
  return {
    enabled: true,
    consoleSanitizer: Boolean(option.console),
    binaryWebdriver: Boolean(option.binaryWebdriver),
    launchArgs: option.binaryWebdriver ? [CDP_GUARD_ARG] : [],
    runtimeEnableRemoved: false,
  };
}

export { CDP_GUARD_ARG };
