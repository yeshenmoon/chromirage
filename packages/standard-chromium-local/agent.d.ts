// Type declarations for the machine-facing agent protocol (agent.js).

import type { Readable, Writable } from "node:stream";

/** A setup/programmer error. Page-level failures are returned as `{ok:false,...}` instead. */
export class AgentError extends Error {
  code: string;
  hint: string;
  constructor(code: string, hint: string, cause?: Error);
  toJSON(): { ok: false; error: string; hint: string };
}

export const SNAPSHOT_MAX_NODES: number;
export const SNAPSHOT_MAX_BYTES: number;
export const MAX_TEXT_CHARS: number;
export const MAX_EVAL_BYTES: number;

export interface AgentFailure {
  ok: false;
  error: string;
  hint: string;
}

export interface SnapshotNode {
  ref: string;
  role: string;
  name: string;
  value?: string;
  depth?: number;
}

export interface SnapshotResult {
  ok: true;
  url: string;
  title: string;
  truncated: boolean;
  nodes: SnapshotNode[];
}

export interface OpenResult {
  ok: true;
  url: string;
  status: number | null;
  vendor: string;
  challenge: {
    kind: string;
    confidence: number;
    embedded: boolean;
    evidence: string[];
  };
}

export interface ActResult {
  ok: true;
  changed: string[];
}

export interface AgentSession {
  open(url: string): Promise<OpenResult | AgentFailure>;
  snapshot(): Promise<SnapshotResult | AgentFailure>;
  click(ref: string): Promise<ActResult | AgentFailure>;
  fill(ref: string, text: string): Promise<ActResult | AgentFailure>;
  press(ref: string, key: string): Promise<ActResult | AgentFailure>;
  select(ref: string, value: string): Promise<ActResult | AgentFailure>;
  text(ref?: string): Promise<{ ok: true; text: string; truncated: boolean } | AgentFailure>;
  attr(ref: string, name: string): Promise<{ ok: true; value: string | null } | AgentFailure>;
  eval(fnSource: string): Promise<{ ok: true; value: unknown; truncated?: boolean } | AgentFailure>;
  screenshot(options?: { fullPage?: boolean }): Promise<{ ok: true; path: string } | AgentFailure>;
  settle(options?: { target?: string; timeoutMs?: number }): Promise<
    { ok: true; vendor: string; passed: boolean; waitedMs: number; reason: string } | AgentFailure
  >;
  close(): Promise<{ ok: true } | AgentFailure>;
  capabilities(): Record<string, unknown>;
}

export interface AgentSessionOptions {
  headless?: boolean;
  launch?: (launchOptions: Record<string, unknown>) => Promise<{
    newPage(): Promise<unknown>;
    close(): Promise<void>;
  }>;
  screenshotDir?: string;
  allowEval?: boolean;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  [launchOption: string]: unknown;
}

export function assertHeadlessSafe(options?: {
  headless?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: string;
}): true;

export function resolveHeadlessLaunch(options?: {
  headless?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: string;
}): { headless: boolean; xvfb: "auto" | undefined };

export function createAgentSession(options?: AgentSessionOptions): AgentSession;

export function capSnapshot(
  rawNodes: Array<{ id: number; role?: string; name?: string; value?: string; depth?: number }>,
  options: {
    url?: string;
    title?: string;
    maxNodes?: number;
    maxBytes?: number;
    refFor: (id: number) => string;
  }
): { result: SnapshotResult; kept: Array<{ ref: string; id: number }> };

export function getCapabilities(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  arch?: string;
}): Record<string, unknown>;

export function resolveBlockedTargets(options?: {
  read?: (relative: string) => string | null;
  embedded?: string | null;
}): {
  targets: Array<{ id: string; vendor: string; url: string; reason: string }>;
  source: "filesystem" | "embedded" | null;
};

export function readPinnedVersions(): {
  playwright: string | null;
  chromium: string | null;
  revision: string | null;
};

export const AGENT_COMMANDS: Record<
  string,
  { args: Record<string, string>; returns: string; description: string }
>;

export function dispatchCommand(session: AgentSession, message: Record<string, unknown>): Promise<unknown>;

export function runLineProtocol(options: {
  session: AgentSession;
  input: Readable;
  output: Writable;
  error?: Writable;
}): Promise<{ commands: number }>;
