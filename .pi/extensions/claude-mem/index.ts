import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { allowedToolSet, toolsAvailable } from "../_shared/allowed-tools.ts";
import { injectionResult, makeDedupe, userPrompt } from "../_shared/inject.ts";

/**
 * Opt-in claude-mem progressive-disclosure extension for little-coder.
 *
 * Disabled by default until explicitly enabled (via CLAUDE_MEM_ENABLED=1,
 * LITTLE_CODER_CLAUDE_MEM=1, `.pi/settings.json` `little_coder.claude_mem.enabled`,
 * or `/claude-mem on`). Keeps guidance within `skill_token_budget` (~300 tokens,
 * see issue #35) and routes through `_shared/inject.ts` so the KV-cached prefix
 * remains intact.
 */

export const CLAUDE_MEM_USER_AGENT = "claude-mem-little-coder/0.1.0";
export const CLAUDE_MEM_DEFAULT_BASE_URL = "http://127.0.0.1:37777";
export const CLAUDE_MEM_MAX_RESPONSE_BYTES = 1024 * 1024;
export const CLAUDE_MEM_DEFAULT_TIMEOUT_MS = 5000;
export const CLAUDE_MEM_DEFAULT_SKILL_TOKEN_BUDGET = 300;

export const CLAUDE_MEM_MCP_TRANSPORTS = {
  stdio: {
    command: "npx",
    args: ["-y", "claude-mem@17.18.1", "mcp"] as const,
  },
  hostedHttp: {
    url: "https://cmem.ai/api/mcp",
    oauthRegisterUrl: "https://cmem.ai/oauth/register",
  },
} as const;

export type ClaudeMemEnv = Record<string, string | undefined>;

export interface ClaudeMemConfig {
  enabled?: boolean;
  baseUrl?: string;
  allowRemote?: boolean;
  allowSave?: boolean;
  project?: string;
  workspaceDir?: string;
  token?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  env?: ClaudeMemEnv;
}

export interface ClaudeMemRecord {
  id?: string | number;
  project?: string | null;
  type?: string;
  obs_type?: string;
  title?: string;
  text?: string;
  narrative?: string;
  [key: string]: unknown;
}

export interface ClaudeMemResponse<T = unknown> {
  ok: boolean;
  offline: boolean;
  status?: number;
  refused?: boolean;
  skipped?: boolean;
  error?: string;
  data?: T;
}

export interface SearchResultData {
  observations: ClaudeMemRecord[];
  sessions: ClaudeMemRecord[];
  prompts: ClaudeMemRecord[];
  totalResults: number;
}

export interface TimelineResultData {
  observationIds: Array<string | number>;
  observations: ClaudeMemRecord[];
  items: ClaudeMemRecord[];
  raw: unknown;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertNoControlChars(value: string, field: string): string {
  if (hasControlChars(value)) {
    throw new Error(`${field} contains invalid control or newline characters`);
  }
  return value;
}

function isIpv4Loopback(host: string): boolean {
  if (isIP(host) !== 4) return false;
  return host.startsWith("127.");
}

function isLoopbackHostname(rawHost: string): boolean {
  const host =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1).toLowerCase()
      : rawHost.toLowerCase();

  if (host === "localhost") return true;
  if (isIpv4Loopback(host)) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;

  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (isIpv4Loopback(mapped)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const firstOctet = (hi >> 8) & 0xff;
      return firstOctet === 127;
    }
  }
  return false;
}

export function validateWorkerUrl(rawUrl: string, allowRemote = false): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("claude-mem worker URL must be a non-empty string");
  }
  assertNoControlChars(rawUrl, "worker URL");

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid claude-mem worker URL: ${rawUrl}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported claude-mem URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("claude-mem worker URL must not embed userinfo credentials");
  }
  if (!parsed.hostname) {
    throw new Error("claude-mem worker URL must include a hostname");
  }

  const loopback = isLoopbackHostname(parsed.hostname);
  if (!loopback) {
    if (!allowRemote) {
      throw new Error(
        `Refusing non-loopback claude-mem worker URL "${parsed.hostname}" without allowRemote=true`,
      );
    }
    if (parsed.protocol !== "https:") {
      throw new Error("Remote claude-mem worker URLs must use https://");
    }
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function validateProject(project: unknown, field = "project"): string {
  if (typeof project !== "string") {
    throw new Error(`${field} must be a non-empty string`);
  }
  assertNoControlChars(project, field);
  const trimmed = project.trim();
  if (!trimmed) {
    throw new Error(`${field} must not be empty or whitespace`);
  }
  return trimmed;
}

export function deriveProjectName(workspaceDir: string): string {
  const validDir = validateProject(workspaceDir, "workspaceDir");
  const abs = resolve(validDir);
  const rawBase = basename(abs) || "workspace";
  const safeBase = rawBase.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const digest = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  return `${safeBase}-${digest}`;
}

export function resolveEffectiveProject(
  requestedProject?: string,
  lockedProject?: string,
  workspaceDir?: string,
): string {
  if (lockedProject !== undefined) {
    const locked = validateProject(lockedProject, "CLAUDE_MEM_PROJECT");
    if (requestedProject !== undefined) {
      const requested = validateProject(requestedProject, "project");
      if (requested !== locked) {
        throw new Error(`Project mismatch: requested "${requested}" does not match locked "${locked}"`);
      }
    }
    return locked;
  }
  if (requestedProject !== undefined) {
    return validateProject(requestedProject, "project");
  }
  if (workspaceDir !== undefined) {
    return deriveProjectName(workspaceDir);
  }
  throw new Error("claude-mem requires a non-empty project or workspaceDir");
}

function isTagBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ">" ||
    ch === "/" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === "\f"
  );
}

/**
 * Linear-time, quote-aware `<private>` tag scrubber.
 * Handles nested tags, quoted `<`/`>` attributes, stray `</private>`, and
 * unclosed `<private...` extending to EOF. Fails closed on step exhaustion.
 */
export function scrubPrivateTags(
  input: string,
  maxOps = Math.max(4096, input.length * 4),
): { text: string; failed: boolean } {
  if (typeof input !== "string" || input.length === 0) {
    return { text: typeof input === "string" ? input : "", failed: false };
  }

  const n = input.length;
  const out: string[] = [];
  let depth = 0;
  let copyFrom = 0;
  let i = 0;
  let ops = 0;

  while (i < n) {
    if (++ops > maxOps) {
      return { text: "", failed: true };
    }
    if (input[i] !== "<") {
      i++;
      continue;
    }

    if (
      i + 8 <= n &&
      input.slice(i + 1, i + 8).toLowerCase() === "private" &&
      isTagBoundary(input[i + 8])
    ) {
      let j = i + 8;
      let quote: string | null = null;
      let lastNonWs = "";
      while (j < n) {
        if (++ops > maxOps) {
          return { text: "", failed: true };
        }
        const ch = input[j];
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
          lastNonWs = ch;
        } else if (ch === ">") {
          break;
        } else if (ch !== " " && ch !== "\t" && ch !== "\r" && ch !== "\n" && ch !== "\f") {
          lastNonWs = ch;
        }
        j++;
      }

      if (j >= n) {
        if (depth === 0) out.push(input.slice(copyFrom, i));
        depth++;
        i = n;
        copyFrom = n;
        break;
      }

      const selfClosing = lastNonWs === "/";
      if (depth === 0) out.push(input.slice(copyFrom, i));
      if (!selfClosing) depth++;
      i = j + 1;
      if (depth === 0) copyFrom = i;
      continue;
    }

    if (
      i + 9 <= n &&
      input[i + 1] === "/" &&
      input.slice(i + 2, i + 9).toLowerCase() === "private" &&
      isTagBoundary(input[i + 9])
    ) {
      let j = i + 9;
      let quote: string | null = null;
      while (j < n) {
        if (++ops > maxOps) {
          return { text: "", failed: true };
        }
        const ch = input[j];
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          break;
        }
        j++;
      }

      if (j >= n) {
        if (depth === 0) out.push(input.slice(copyFrom, i));
        i = n;
        copyFrom = n;
        break;
      }

      if (depth === 0) {
        out.push(input.slice(copyFrom, i));
        copyFrom = j + 1;
      } else {
        depth--;
        if (depth === 0) copyFrom = j + 1;
      }
      i = j + 1;
      continue;
    }

    i++;
  }

  if (depth === 0 && copyFrom < n) {
    out.push(input.slice(copyFrom));
  }
  return { text: out.join(""), failed: false };
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const BEARER_TOKEN_RE = /\bbearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const API_KEY_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-(?:proj-|ant-[A-Za-z0-9_-]*|svcacct-)?[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])AKIA[A-Z0-9]{12,}(?![A-Za-z0-9])/gi,
  /(?<![A-Za-z0-9])xox[bpas]-[A-Za-z0-9-]{8,}(?![A-Za-z0-9])/gi,
];

export function tryRedactString(
  input: string,
  maxOps?: number,
): { text: string; failed: boolean } {
  const scrubbed = scrubPrivateTags(input, maxOps);
  if (scrubbed.failed) return { text: "", failed: true };
  let out = scrubbed.text.replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]");
  out = out.replace(BEARER_TOKEN_RE, "Bearer [REDACTED]");
  for (const re of API_KEY_PATTERNS) {
    out = out.replace(re, "[REDACTED_KEY]");
  }
  return { text: out, failed: false };
}

export function redactString(input: string): string {
  return tryRedactString(input).text;
}

export function tryRedactSecrets<T>(
  value: T,
  maxOps?: number,
  depth = 0,
  seen = new WeakSet<object>(),
): { value: T; failed: boolean } {
  if (depth > 32) {
    return { value: "[REDACTED_DEPTH_LIMIT]" as unknown as T, failed: false };
  }
  if (typeof value === "string") {
    const res = tryRedactString(value, maxOps);
    return { value: res.text as unknown as T, failed: res.failed };
  }
  if (value === null || typeof value !== "object") {
    return { value, failed: false };
  }
  if (seen.has(value as object)) {
    return { value: "[Circular]" as unknown as T, failed: false };
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    for (const item of value) {
      const itemRes = tryRedactSecrets(item, maxOps, depth + 1, seen);
      if (itemRes.failed) return { value: [] as unknown as T, failed: true };
      arr.push(itemRes.value);
    }
    return { value: arr as unknown as T, failed: false };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    const cleanKey = tryRedactString(k, maxOps);
    if (cleanKey.failed) return { value: {} as T, failed: true };
    const cleanVal = tryRedactSecrets(v, maxOps, depth + 1, seen);
    if (cleanVal.failed) return { value: {} as T, failed: true };
    out[cleanKey.text] = cleanVal.value;
  }
  return { value: out as T, failed: false };
}

export function redactSecrets<T>(value: T, depth = 0, seen = new WeakSet<object>()): T {
  const res = tryRedactSecrets(value, undefined, depth, seen);
  return res.failed ? ({} as T) : res.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function filterRowsByProject<T>(rows: readonly T[], expectedProject: string): T[] {
  const out: T[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (typeof row.project === "string" && row.project === expectedProject) {
      out.push(row as T);
    }
  }
  return out;
}

const USER_PROMPT_HEADING_RE = /^(?:#{1,6}\s*)?User Prompt #\d+\b/i;

export function extractTimelineObservationIds(
  payload: unknown,
  expectedProject: string,
): { observationIds: Array<string | number>; observations: ClaudeMemRecord[]; items: ClaudeMemRecord[] } {
  const ids: Array<string | number> = [];
  const seen = new Set<string>();
  const excludedIds = new Set<string>();
  const observations: ClaudeMemRecord[] = [];
  const items: ClaudeMemRecord[] = [];

  const markExcluded = (id: unknown) => {
    if (typeof id === "number" && Number.isFinite(id)) {
      excludedIds.add(String(id));
    } else if (typeof id === "string" && id.trim() !== "") {
      excludedIds.add(id.trim());
    }
  };

  const pushId = (id: unknown) => {
    if (typeof id === "number" && Number.isFinite(id)) {
      const key = String(id);
      if (!excludedIds.has(key) && !seen.has(key)) {
        seen.add(key);
        ids.push(id);
      }
    } else if (typeof id === "string" && id.trim() !== "") {
      const trimmed = id.trim();
      if (!excludedIds.has(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed);
        ids.push(trimmed);
      }
    }
  };

  const collectStructured = (rows: readonly unknown[], target: ClaudeMemRecord[]) => {
    for (const row of rows) {
      if (!isRecord(row)) continue;
      if (typeof row.project !== "string" || row.project !== expectedProject) {
        markExcluded(row.id);
        continue;
      }
      if (typeof row.title === "string" && USER_PROMPT_HEADING_RE.test(row.title.trim())) continue;
      target.push(row as ClaudeMemRecord);
      pushId(row.id);
    }
  };

  const inspectText = (text: string) => {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || USER_PROMPT_HEADING_RE.test(trimmed)) continue;
      const sanitized = trimmed.replace(/\bUser Prompt #\d+\b/gi, "");
      for (const m of sanitized.matchAll(/(?:^|[\s[(])#(\d+)\b/g)) {
        const num = Number(m[1]);
        if (Number.isFinite(num)) pushId(num);
      }
    }
  };

  if (Array.isArray(payload)) {
    collectStructured(payload, observations);
    return { observationIds: ids, observations, items };
  }

  if (!isRecord(payload)) {
    if (typeof payload === "string") inspectText(payload);
    return { observationIds: ids, observations, items };
  }

  if (Array.isArray(payload.observations)) {
    collectStructured(payload.observations, observations);
  }

  if (Array.isArray(payload.items)) {
    collectStructured(payload.items, items);
  }

  if (Array.isArray(payload.content)) {
    for (const block of payload.content) {
      if (!isRecord(block) || typeof block.text !== "string") continue;
      if (typeof block.project === "string" && block.project !== expectedProject) continue;
      inspectText(block.text);
    }
  }

  if (typeof payload.text === "string") {
    if (typeof payload.project !== "string" || payload.project === expectedProject) {
      inspectText(payload.text);
    }
  }

  return { observationIds: ids, observations, items };
}

function normalizeSearchData(payload: unknown, expectedProject: string): SearchResultData {
  if (Array.isArray(payload)) {
    const observations = filterRowsByProject(payload, expectedProject) as ClaudeMemRecord[];
    return {
      observations,
      sessions: [],
      prompts: [],
      totalResults: observations.length,
    };
  }
  if (!isRecord(payload)) {
    return { observations: [], sessions: [], prompts: [], totalResults: 0 };
  }

  const rawObs = Array.isArray(payload.observations)
    ? payload.observations
    : Array.isArray(payload.results)
      ? payload.results
      : [];
  const rawSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
  const rawPrompts = Array.isArray(payload.prompts) ? payload.prompts : [];

  const observations = filterRowsByProject(rawObs, expectedProject) as ClaudeMemRecord[];
  const sessions = filterRowsByProject(rawSessions, expectedProject) as ClaudeMemRecord[];
  const prompts = filterRowsByProject(rawPrompts, expectedProject) as ClaudeMemRecord[];

  return {
    observations,
    sessions,
    prompts,
    totalResults: observations.length + sessions.length + prompts.length,
  };
}

function safeJsonParse(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export class ClaudeMemClient {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly allowRemote: boolean;
  readonly allowSave: boolean;
  readonly lockedProject?: string;
  readonly workspaceDir?: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  private readonly token?: string;

  constructor(config: ClaudeMemConfig = {}) {
    this.enabled = config.enabled === true;
    this.allowRemote = config.allowRemote === true;
    this.allowSave = config.allowSave === true;
    this.baseUrl = validateWorkerUrl(config.baseUrl ?? CLAUDE_MEM_DEFAULT_BASE_URL, this.allowRemote);
    const envProjectRaw = (config.env ?? process.env).CLAUDE_MEM_PROJECT;
    if (envProjectRaw !== undefined) {
      const envLocked = validateProject(envProjectRaw, "CLAUDE_MEM_PROJECT");
      if (config.project !== undefined) {
        const cfgProject = validateProject(config.project, "project");
        if (cfgProject !== envLocked) {
          throw new Error(
            `Project mismatch: config project "${cfgProject}" does not match CLAUDE_MEM_PROJECT "${envLocked}"`,
          );
        }
      }
      this.lockedProject = envLocked;
    } else {
      this.lockedProject = config.project !== undefined ? validateProject(config.project) : undefined;
    }
    this.workspaceDir = config.workspaceDir;
    this.token = config.token?.trim() ? config.token.trim() : undefined;
    this.timeoutMs = config.timeoutMs ?? CLAUDE_MEM_DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = Math.min(
      config.maxResponseBytes ?? CLAUDE_MEM_MAX_RESPONSE_BYTES,
      CLAUDE_MEM_MAX_RESPONSE_BYTES,
    );
  }

  private resolveProject(requestedProject?: string): string {
    return resolveEffectiveProject(requestedProject, this.lockedProject, this.workspaceDir);
  }

  private requestJson(
    method: "GET" | "POST",
    pathAndQuery: string,
    opts: { includeAuth: boolean; body?: unknown },
  ): Promise<ClaudeMemResponse<unknown>> {
    if (!this.enabled) {
      return Promise.resolve({
        ok: false,
        offline: false,
        refused: true,
        error: "claude-mem integration is disabled by default",
      });
    }

    let urlObj: URL;
    try {
      urlObj = new URL(`${this.baseUrl}${pathAndQuery}`);
    } catch (err) {
      return Promise.resolve({
        ok: false,
        offline: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const bodyText = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const bodyBytes = bodyText !== undefined ? Buffer.byteLength(bodyText, "utf8") : 0;

    const headers: Record<string, string> = {
      "User-Agent": CLAUDE_MEM_USER_AGENT,
      Accept: "application/json",
    };
    if (bodyText !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(bodyBytes);
    }
    if (opts.includeAuth && this.token) {
      headers["X-Claude-Mem-Token"] = this.token;
      headers["Authorization"] = `Bearer ${this.token}`;
    }

    const transport = urlObj.protocol === "https:" ? https : http;

    return new Promise((resolvePromise) => {
      let settled = false;
      const finish = (result: ClaudeMemResponse<unknown>) => {
        if (settled) return;
        settled = true;
        resolvePromise(result);
      };

      const req = transport.request(
        {
          protocol: urlObj.protocol,
          hostname: urlObj.hostname,
          port: urlObj.port || undefined,
          path: `${urlObj.pathname}${urlObj.search}`,
          method,
          headers,
          agent: false,
          timeout: this.timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;

          if (status >= 300 && status < 400) {
            res.resume();
            finish({
              ok: false,
              offline: false,
              status,
              error: `HTTP redirect (${status}) refused`,
            });
            return;
          }

          const rawCl = res.headers["content-length"];
          let expectedLength: number | undefined;
          if (rawCl !== undefined) {
            const clStr = Array.isArray(rawCl) ? rawCl[0] : rawCl;
            if (!/^\d+$/.test(clStr.trim())) {
              req.destroy();
              finish({
                ok: false,
                offline: true,
                status,
                error: "Invalid Content-Length header",
              });
              return;
            }
            expectedLength = Number(clStr.trim());
            if (!Number.isSafeInteger(expectedLength) || expectedLength > this.maxResponseBytes) {
              req.destroy();
              finish({
                ok: false,
                offline: false,
                status,
                error: `Response Content-Length exceeds ${this.maxResponseBytes} byte cap`,
              });
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let ended = false;

          res.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > this.maxResponseBytes) {
              req.destroy();
              finish({
                ok: false,
                offline: false,
                status,
                error: `Response exceeded ${this.maxResponseBytes} byte cap`,
              });
              return;
            }
            chunks.push(buf);
          });

          res.on("aborted", () => {
            finish({
              ok: false,
              offline: true,
              status,
              error: "Response stream aborted",
            });
          });

          res.on("close", () => {
            if (!ended) {
              finish({
                ok: false,
                offline: true,
                status,
                error: "Response stream closed before completion",
              });
            }
          });

          res.on("end", () => {
            ended = true;
            if (expectedLength !== undefined && totalBytes !== expectedLength) {
              finish({
                ok: false,
                offline: true,
                status,
                error: `Incomplete response body (${totalBytes} of ${expectedLength} bytes)`,
              });
              return;
            }

            const rawBody = Buffer.concat(chunks).toString("utf8");
            if (status < 200 || status >= 300) {
              finish({
                ok: false,
                offline: true,
                status,
                error: `HTTP ${status}`,
              });
              return;
            }

            if (!rawBody.trim()) {
              finish({ ok: true, offline: false, status, data: null });
              return;
            }

            const parsed = safeJsonParse(rawBody);
            if (!parsed.ok) {
              finish({
                ok: false,
                offline: true,
                status,
                error: `Invalid JSON response: ${parsed.error}`,
              });
              return;
            }

            finish({ ok: true, offline: false, status, data: parsed.value });
          });
        },
      );

      req.on("timeout", () => {
        req.destroy(new Error("Request timeout"));
      });

      req.on("error", (err) => {
        finish({
          ok: false,
          offline: true,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      if (bodyText !== undefined) {
        req.write(bodyText);
      }
      req.end();
    });
  }

  async health(): Promise<ClaudeMemResponse<unknown>> {
    return this.requestJson("GET", "/api/health", { includeAuth: false });
  }

  async search(params: {
    query: string;
    project?: string;
    obsType?: string;
    kind?: string;
    limit?: number;
    offset?: number;
  }): Promise<ClaudeMemResponse<SearchResultData>> {
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, error: err instanceof Error ? err.message : String(err) };
    }

    const qs = new URLSearchParams();
    qs.set("format", "json");
    qs.set("project", project);
    qs.set("query", params.query);
    if (params.obsType) qs.set("obs_type", params.obsType);
    if (params.kind) qs.set("type", params.kind);
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));

    const res = await this.requestJson("GET", `/api/search?${qs.toString()}`, { includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: normalizeSearchData(res.data, project),
    };
  }

  async semanticSearch(params: {
    query: string;
    project?: string;
    limit?: number;
  }): Promise<ClaudeMemResponse<SearchResultData>> {
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, error: err instanceof Error ? err.message : String(err) };
    }

    const trimmed = typeof params.query === "string" ? params.query.trim() : "";
    if (trimmed.length === 0) {
      return {
        ok: true,
        offline: false,
        skipped: true,
        data: { observations: [], sessions: [], prompts: [], totalResults: 0 },
      };
    }

    if ([...trimmed].length < 3) {
      return this.search({ query: trimmed, project, limit: params.limit });
    }

    const body: Record<string, unknown> = { q: trimmed, project };
    if (params.limit !== undefined) body.limit = params.limit;

    const res = await this.requestJson("POST", "/api/context/semantic", {
      includeAuth: true,
      body,
    });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: normalizeSearchData(res.data, project),
    };
  }

  async timeline(params: {
    anchor?: string | number;
    query?: string;
    project?: string;
    depthBefore?: number;
    depthAfter?: number;
  }): Promise<ClaudeMemResponse<TimelineResultData>> {
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, error: err instanceof Error ? err.message : String(err) };
    }

    const hasAnchor =
      params.anchor !== undefined && params.anchor !== null && String(params.anchor).trim() !== "";
    const hasQuery = typeof params.query === "string" && params.query.trim() !== "";
    if (hasAnchor === hasQuery) {
      return {
        ok: false,
        offline: false,
        error: "timeline requires exactly one of anchor or query (anchor XOR query)",
      };
    }

    const qs = new URLSearchParams();
    qs.set("project", project);
    if (hasAnchor) qs.set("anchor", String(params.anchor).trim());
    if (hasQuery) qs.set("query", params.query!.trim());
    if (params.depthBefore !== undefined) qs.set("depth_before", String(params.depthBefore));
    if (params.depthAfter !== undefined) qs.set("depth_after", String(params.depthAfter));

    const res = await this.requestJson("GET", `/api/timeline?${qs.toString()}`, { includeAuth: true });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }

    if (isRecord(res.data) && res.data.isError === true) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        error: "Timeline request returned isError: true",
      };
    }

    const extracted = extractTimelineObservationIds(res.data, project);
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: {
        ...extracted,
        raw: res.data,
      },
    };
  }

  async getObservationsBatch(params: {
    ids: Array<string | number>;
    project?: string;
  }): Promise<ClaudeMemResponse<{ observations: ClaudeMemRecord[] }>> {
    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (err) {
      return { ok: false, offline: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (!Array.isArray(params.ids) || params.ids.length === 0) {
      return { ok: true, offline: false, data: { observations: [] } };
    }

    const res = await this.requestJson("POST", "/api/observations/batch", {
      includeAuth: true,
      body: { ids: params.ids, project, countAccess: false },
    });
    if (!res.ok) {
      return {
        ok: false,
        offline: res.offline,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.refused ? { refused: true } : {}),
        error: res.error,
      };
    }

    const rawList = Array.isArray(res.data)
      ? res.data
      : isRecord(res.data) && Array.isArray(res.data.observations)
        ? res.data.observations
        : [];
    return {
      ok: true,
      offline: false,
      status: res.status,
      data: {
        observations: filterRowsByProject(rawList, project) as ClaudeMemRecord[],
      },
    };
  }

  async saveMemory(params: {
    text: string;
    title?: string;
    project?: string;
    metadata?: Record<string, unknown>;
    _maxPrivateOps?: number;
  }): Promise<ClaudeMemResponse<unknown>> {
    if (!this.allowSave) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: "Memory save is disabled by default (allowSave=false)",
      };
    }

    let project: string;
    try {
      project = this.resolveProject(params.project);
    } catch (err) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const textRedacted = tryRedactString(params.text ?? "", params._maxPrivateOps);
    if (textRedacted.failed) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: "Refused save: private-tag scrubbing failed closed",
      };
    }

    const cleanText = textRedacted.text.trim();
    if (!cleanText) {
      return {
        ok: false,
        offline: false,
        refused: true,
        error: "Refused save: text is empty after redaction",
      };
    }

    const body: Record<string, unknown> = {
      text: cleanText,
      project,
    };
    if (params.title !== undefined) {
      const titleRedacted = tryRedactString(params.title, params._maxPrivateOps);
      if (titleRedacted.failed) {
        return {
          ok: false,
          offline: false,
          refused: true,
          error: "Refused save: title private-tag scrubbing failed closed",
        };
      }
      body.title = titleRedacted.text.trim();
    }
    if (params.metadata !== undefined) {
      const metaRedacted = tryRedactSecrets(params.metadata, params._maxPrivateOps);
      if (metaRedacted.failed) {
        return {
          ok: false,
          offline: false,
          refused: true,
          error: "Refused save: metadata private-tag scrubbing failed closed",
        };
      }
      body.metadata = metaRedacted.value;
    }

    const res = await this.requestJson("POST", "/api/memory/save", {
      includeAuth: true,
      body,
    });
    if (!res.ok) {
      return res;
    }

    if (
      isRecord(res.data) &&
      (res.data.success === false || res.data.saved === false || res.data.ok === false)
    ) {
      return {
        ok: false,
        offline: false,
        status: res.status,
        refused: true,
        error: "Worker refused memory save",
        data: res.data,
      };
    }

    return res;
  }
}

export function buildClaudeMemSkillCard(budgetTokens = CLAUDE_MEM_DEFAULT_SKILL_TOKEN_BUDGET): string {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return "";
  const full = [
    "",
    "## Claude-Mem Recall",
    "Use 3-step progressive disclosure before guessing past decisions:",
    "1. `claude_mem_search(query)` for compact index matches.",
    "2. `claude_mem_timeline(anchor | query)` for surrounding context.",
    "3. `claude_mem_get_observations(ids)` for exact details.",
    "Wrap secrets in `<private>...</private>`; saving is off unless opted in.",
    "",
  ].join("\n");

  const maxChars = Math.floor(budgetTokens * 3.5);
  if (full.length <= maxChars) return full;

  const compact = "\n## Claude-Mem\nSearch -> Timeline -> Get observations (`claude_mem_*`).\n";
  if (compact.length <= maxChars) return compact;
  return maxChars >= 24 ? compact.slice(0, maxChars) : "";
}

function readSettingsClaudeMemConfig(): Partial<ClaudeMemConfig> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "settings.json"),
    join(process.env.HOME ?? "", ".pi", "agent", "settings.json"),
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf-8"));
      const cfg = parsed?.little_coder?.claude_mem;
      if (isRecord(cfg)) {
        return {
          enabled: cfg.enabled === true,
          baseUrl: typeof cfg.base_url === "string" ? cfg.base_url : undefined,
          allowRemote: cfg.allow_remote === true,
          allowSave: cfg.allow_save === true,
          project: typeof cfg.project === "string" ? cfg.project : undefined,
        };
      }
    } catch {
      // Ignore malformed settings
    }
  }
  return {};
}

export function resolveExtensionConfig(
  overrides: Partial<ClaudeMemConfig> = {},
  env: ClaudeMemEnv = process.env,
): ClaudeMemConfig {
  const settings = readSettingsClaudeMemConfig();
  const envEnabled =
    env.CLAUDE_MEM_ENABLED === "1" ||
    env.CLAUDE_MEM_ENABLED === "true" ||
    env.LITTLE_CODER_CLAUDE_MEM === "1";

  let lockedProject: string | undefined;
  if (env.CLAUDE_MEM_PROJECT !== undefined) {
    lockedProject = validateProject(env.CLAUDE_MEM_PROJECT, "CLAUDE_MEM_PROJECT");
    if (overrides.project !== undefined) {
      const overrideProj = validateProject(overrides.project, "project");
      if (overrideProj !== lockedProject) {
        throw new Error(
          `Project mismatch: override project "${overrideProj}" does not match CLAUDE_MEM_PROJECT "${lockedProject}"`,
        );
      }
    }
  } else {
    lockedProject = overrides.project ?? settings.project;
  }

  return {
    enabled: overrides.enabled ?? (envEnabled || settings.enabled === true),
    baseUrl: overrides.baseUrl ?? env.CLAUDE_MEM_URL ?? settings.baseUrl ?? CLAUDE_MEM_DEFAULT_BASE_URL,
    allowRemote: overrides.allowRemote ?? (env.CLAUDE_MEM_ALLOW_REMOTE === "1" || settings.allowRemote === true),
    allowSave: overrides.allowSave ?? (env.CLAUDE_MEM_ALLOW_SAVE === "1" || settings.allowSave === true),
    project: lockedProject,
    workspaceDir: overrides.workspaceDir ?? process.cwd(),
    token: overrides.token ?? env.CLAUDE_MEM_TOKEN,
    timeoutMs: overrides.timeoutMs,
    maxResponseBytes: overrides.maxResponseBytes,
    env: overrides.env ?? env,
  };
}

export default function setupClaudeMem(pi: ExtensionAPI, overrides: Partial<ClaudeMemConfig> = {}) {
  let runtimeConfig = resolveExtensionConfig(overrides);
  let client = new ClaudeMemClient(runtimeConfig);
  const toolsRegistered = client.enabled;
  const shouldInject = makeDedupe();

  const refreshClient = (nextEnabled?: boolean) => {
    if (nextEnabled !== undefined) {
      runtimeConfig = { ...runtimeConfig, enabled: nextEnabled };
    }
    client = new ClaudeMemClient(runtimeConfig);
  };

  pi.registerCommand("claude-mem", {
    description: "Opt-in claude-mem memory bridge: /claude-mem [status|on|off|mcp]",
    handler: async (args: string, ctx: any) => {
      const cmd = (args ?? "").trim().toLowerCase();
      if (cmd === "on") {
        if (!toolsRegistered) {
          ctx.ui?.notify?.(
            "claude-mem tools were not registered at startup; enable CLAUDE_MEM_ENABLED=1 or little_coder.claude_mem.enabled: true before starting",
            "info",
          );
          return;
        }
        refreshClient(true);
        ctx.ui?.notify?.("claude-mem enabled for this session", "info");
        return;
      }
      if (cmd === "off") {
        refreshClient(false);
        ctx.ui?.notify?.("claude-mem disabled", "info");
        return;
      }
      if (cmd === "mcp") {
        ctx.ui?.notify?.(
          `stdio: ${CLAUDE_MEM_MCP_TRANSPORTS.stdio.command} ${CLAUDE_MEM_MCP_TRANSPORTS.stdio.args.join(" ")} | hosted: ${CLAUDE_MEM_MCP_TRANSPORTS.hostedHttp.url}`,
          "info",
        );
        return;
      }
      ctx.ui?.notify?.(
        `claude-mem: ${toolsRegistered && client.enabled ? "enabled" : "disabled"} (${client.baseUrl})`,
        "info",
      );
    },
  });

  pi.on("before_agent_start", async (event) => {
    if (!toolsRegistered || !client.enabled) return;
    if (!userPrompt(event)) return;

    const opts: any = (event as any).systemPromptOptions ?? {};
    const lc = opts.littleCoder ?? {};
    const allowed = allowedToolSet(lc);
    if (!toolsAvailable(["claude_mem_search"], allowed)) return;

    const budget =
      typeof lc.skillTokenBudget === "number"
        ? lc.skillTokenBudget
        : CLAUDE_MEM_DEFAULT_SKILL_TOKEN_BUDGET;
    const block = buildClaudeMemSkillCard(budget);
    if (!block || !shouldInject(block)) return;

    return injectionResult("lc-claude-mem", block, event.systemPrompt ?? "");
  });

  if (!client.enabled) {
    return;
  }

  pi.registerTool({
    name: "claude_mem_search",
    label: "ClaudeMemSearch",
    description: "Search claude-mem observations/sessions (step 1 of progressive disclosure).",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
      project: Type.Optional(Type.String({ description: "Project identifier override" })),
      obsType: Type.Optional(Type.String({ description: "Observation type filter (obs_type)" })),
      kind: Type.Optional(Type.String({ description: "Result kind filter (type)" })),
      limit: Type.Optional(Type.Number({ description: "Max results" })),
    }),
    async execute(_id, params) {
      const res = await client.search(params);
      return {
        content: [{ type: "text", text: JSON.stringify(res) }],
        details: {},
        ...(res.ok ? {} : { isError: true }),
      };
    },
  });

  pi.registerTool({
    name: "claude_mem_timeline",
    label: "ClaudeMemTimeline",
    description: "Fetch chronological context around an anchor ID OR query (step 2).",
    parameters: Type.Object({
      anchor: Type.Optional(Type.Union([Type.String(), Type.Number()])),
      query: Type.Optional(Type.String({ description: "Query when anchor is omitted" })),
      project: Type.Optional(Type.String({ description: "Project identifier override" })),
      depthBefore: Type.Optional(Type.Number()),
      depthAfter: Type.Optional(Type.Number()),
    }),
    async execute(_id, params) {
      const res = await client.timeline(params);
      return {
        content: [{ type: "text", text: JSON.stringify(res) }],
        details: {},
        ...(res.ok ? {} : { isError: true }),
      };
    },
  });

  pi.registerTool({
    name: "claude_mem_get_observations",
    label: "ClaudeMemGetObservations",
    description: "Fetch full observations by ID with countAccess: false (step 3).",
    parameters: Type.Object({
      ids: Type.Array(Type.Union([Type.String(), Type.Number()])),
      project: Type.Optional(Type.String({ description: "Project identifier override" })),
    }),
    async execute(_id, params) {
      const res = await client.getObservationsBatch(params);
      return {
        content: [{ type: "text", text: JSON.stringify(res) }],
        details: {},
        ...(res.ok ? {} : { isError: true }),
      };
    },
  });

  pi.registerTool({
    name: "claude_mem_save",
    label: "ClaudeMemSave",
    description: "Save a durable note to claude-mem (disabled unless allowSave=true).",
    parameters: Type.Object({
      text: Type.String({ description: "Memory content to save" }),
      title: Type.Optional(Type.String({ description: "Short descriptive title" })),
      project: Type.Optional(Type.String({ description: "Project identifier override" })),
    }),
    async execute(_id, params) {
      const res = await client.saveMemory(params);
      return {
        content: [{ type: "text", text: JSON.stringify(res) }],
        details: {},
        ...(res.ok ? {} : { isError: true }),
      };
    },
  });
}
