import { chromium } from "playwright";

const launchKeys = ["headless", "timeout", "locale", "timezone", "timezoneId", "viewport", "colorScheme"];
const contextKeys = [...launchKeys, "contextOptions"];
const persistentKeys = [...contextKeys, "userDataDir"];
const persistentSettings = ["locale", "timezoneId", "viewport", "colorScheme", "acceptDownloads"];
const temporarySettings = [...persistentSettings, "storageState"];

function checkKeys(options, keys, label) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError(`${label} expects an options object`);
  }
  for (const key of Object.keys(options)) {
    if (!keys.includes(key)) {
      throw new TypeError(`${label}: unsupported option "${key}". Supported: ${keys.join(", ")}.`);
    }
  }
}

function browserOptions({ headless, timeout }) {
  if (headless !== undefined && typeof headless !== "boolean") {
    throw new TypeError("headless must be a boolean");
  }
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
    throw new TypeError("timeout must be a finite, nonnegative number in milliseconds");
  }
  return { channel: "chromium", headless, timeout };
}

function contextOptions(options, supportedSettings) {
  const nested = options.contextOptions === undefined ? {} : options.contextOptions;
  checkKeys(nested, supportedSettings, "contextOptions");
  const settings = { ...nested };
  for (const key of ["locale", "timezoneId", "colorScheme", "viewport"]) {
    if (options[key] !== undefined) settings[key] = options[key];
  }
  if (options.timezone !== undefined) settings.timezoneId = options.timezone;
  const { viewport } = settings;
  if (viewport !== undefined && viewport !== null) {
    checkKeys(viewport, ["width", "height"], "viewport");
    for (const dimension of ["width", "height"]) {
      if (!Number.isInteger(viewport[dimension]) || viewport[dimension] <= 0) {
        throw new TypeError(`viewport.${dimension} must be a positive integer`);
      }
    }
  }
  return settings;
}

function withDefaults(defaults, overrides) {
  if (overrides === undefined) return { ...defaults };
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    return { ...defaults, ...overrides };
  }
  return overrides;
}

export async function launch(options = {}) {
  checkKeys(options, launchKeys, "launch");
  const defaults = contextOptions(options, []);
  const browser = await chromium.launch(browserOptions(options));
  if (Object.keys(defaults).length) {
    const newContext = browser.newContext.bind(browser);
    const newPage = browser.newPage.bind(browser);
    browser.newContext = (overrides, ...rest) => newContext(withDefaults(defaults, overrides), ...rest);
    browser.newPage = (overrides, ...rest) => newPage(withDefaults(defaults, overrides), ...rest);
  }
  return browser;
}

export async function launchContext(options = {}) {
  checkKeys(options, contextKeys, "launchContext");
  const settings = { viewport: null, ...contextOptions(options, temporarySettings) };
  const browser = await chromium.launch(browserOptions(options));
  try {
    const context = await browser.newContext(settings);
    const closeContext = context.close.bind(context);
    let closing;
    context.close = closeOptions => {
      closing ??= (async () => {
        let contextError;
        let hasContextError = false;
        try {
          await closeContext(closeOptions);
        } catch (error) {
          hasContextError = true;
          contextError = error;
        }
        try {
          await browser.close(closeOptions);
        } catch (browserError) {
          if (hasContextError) {
            throw new AggregateError([contextError, browserError], "Context close and browser cleanup both failed");
          }
          throw browserError;
        }
        if (hasContextError) throw contextError;
      })();
      return closing;
    };
    return context;
  } catch (error) {
    try {
      await browser.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Context creation and browser cleanup both failed");
    }
    throw error;
  }
}

export async function launchPersistentContext(options) {
  checkKeys(options, persistentKeys, "launchPersistentContext");
  if (typeof options.userDataDir !== "string" || !options.userDataDir.trim()) {
    throw new TypeError("launchPersistentContext requires a nonempty profile directory in userDataDir");
  }
  return chromium.launchPersistentContext(options.userDataDir, {
    viewport: null,
    ...browserOptions(options),
    ...contextOptions(options, persistentSettings),
  });
}
