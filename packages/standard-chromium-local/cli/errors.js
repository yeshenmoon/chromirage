export class CliError extends Error {
  constructor(message, { fix = null, code = "LC_ERROR", exitCode = 1 } = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.fix = fix;
    this.exitCode = exitCode;
  }
}

export class BrowserMissingError extends CliError {
  constructor(message, { fix = "lc install-browser", code = "LC_BROWSER_MISSING", ...rest } = {}) {
    super(message, { fix, code, ...rest });
    this.name = "BrowserMissingError";
  }
}

export class InstallDeclinedError extends BrowserMissingError {
  constructor(message, options = {}) {
    super(message, { code: "LC_INSTALL_DECLINED", ...options });
    this.name = "InstallDeclinedError";
  }
}

export class NetworkUnavailableError extends CliError {
  constructor(message, options = {}) {
    super(message, { code: "LC_NETWORK_UNAVAILABLE", ...options });
    this.name = "NetworkUnavailableError";
  }
}
