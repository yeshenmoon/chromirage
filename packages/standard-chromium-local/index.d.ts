import type { Browser, BrowserContext, BrowserContextOptions } from "playwright";

export interface LaunchOptions {
  /** Defaults to true. */
  headless?: boolean;
  /** Launch timeout in milliseconds. Defaults to 30000. Use 0 for no timeout. */
  timeout?: number;
  /** Defaults inherited by new pages and contexts. */
  locale?: string;
  /** IANA time zone. Takes precedence over timezoneId if both are supplied. */
  timezone?: string;
  timezoneId?: string;
  viewport?: BrowserContextOptions["viewport"];
  colorScheme?: BrowserContextOptions["colorScheme"];
}

type ContextSettings = Pick<BrowserContextOptions, "locale" | "timezoneId" | "viewport" | "colorScheme" | "acceptDownloads">;

export interface LaunchContextOptions extends LaunchOptions {
  contextOptions?: ContextSettings & Pick<BrowserContextOptions, "storageState">;
}

export interface LaunchPersistentContextOptions extends Omit<LaunchContextOptions, "contextOptions"> {
  /** Nonempty path to the profile directory. */
  userDataDir: string;
  contextOptions?: ContextSettings;
}

export function launch(options?: LaunchOptions): Promise<Browser>;
export function launchContext(options?: LaunchContextOptions): Promise<BrowserContext>;
export function launchPersistentContext(options: LaunchPersistentContextOptions): Promise<BrowserContext>;
