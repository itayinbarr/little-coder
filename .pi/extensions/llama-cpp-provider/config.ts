// Pure config-loading logic for the providers extension. Kept separate from
// the pi wiring in index.ts so it can be unit-tested without a pi runtime.
//
// Schema (all required unless noted):
//   {
//     "providers": {
//       "<name>": {
//         "api": "openai-completions",
//         "baseUrl": "http://...",
//         "apiKey": "ENV_VAR_NAME",
//         "models": [ { id, name, reasoning, input, contextWindow, maxTokens, cost }, ... ]
//       }, ...
//     }
//   }

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProviderModelEntry {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface ProviderEntry {
  api: string;
  baseUrl: string;
  apiKey: string;
  models: ProviderModelEntry[];
}

export interface ModelsFile {
  providers: Record<string, ProviderEntry>;
  /** "provider/id" of the model a bare launch selects. Read by the launcher for
   *  the default-model decision, and by the context probe: behind a router the
   *  probe has to ask about the model the user actually declared, not whichever
   *  one happens to sit at array index 0 (issue #121). */
  default?: string;
}

export interface LoadResult {
  providers: Record<string, ProviderEntry>;
  /** Files that were attempted, in resolution order. Useful for diagnostics. */
  sources: { path: string; status: "ok" | "missing" | "invalid"; error?: string }[];
  /** Merged top-level `default` ("provider/id"), user override winning. */
  defaultRef?: string;
}

/** The model id a provider's declared default names, or undefined when the
 *  default belongs to another provider (or nothing is declared). Splits on the
 *  FIRST slash only: llama-swap preset ids routinely contain slashes
 *  (`unsloth/Qwen3.6-35B-A3B-GGUF`), so splitting on every slash would mangle
 *  exactly the ids this exists to look up. */
export function defaultModelIdFor(providerName: string, defaultRef: string | undefined): string | undefined {
  if (!defaultRef) return undefined;
  const slash = defaultRef.indexOf("/");
  if (slash < 0) return undefined;
  return defaultRef.slice(0, slash) === providerName ? defaultRef.slice(slash + 1) : undefined;
}

/** Provider env knob: if set, overrides the provider's baseUrl. Originally a
 *  back-compat shim for the two providers we shipped before the data-driven
 *  refactor; kept as the per-provider env-override pattern for any provider
 *  whose baseUrl changes between deployments. */
const LEGACY_BASE_URL_ENV: Record<string, string> = {
  llamacpp: "LLAMACPP_BASE_URL",
  ollama: "OLLAMA_BASE_URL",
  lmstudio: "LMSTUDIO_BASE_URL",
};

export const DEFAULT_LITELLM_BASE_URL = "http://127.0.0.1:4000/v1";

/** Normalize an OpenAI-compatible base URL so it ends with `/v1` and has no
 *  trailing slash (e.g. `http://host:4000` → `http://host:4000/v1`). */
export function normalizeOpenAIBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** Resolve the LiteLLM proxy base URL from env (`LITELLM_BASE_URL`, falling
 *  back to LiteLLM's official `LITELLM_API_BASE`). Returns undefined when
 *  neither env var is set. */
export function resolveLiteLLMBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.LITELLM_BASE_URL?.trim() || env.LITELLM_API_BASE?.trim();
  return raw ? normalizeOpenAIBaseUrl(raw) : undefined;
}

/** Resolution order for the user-override file. First existing path wins. */
export function resolveOverridePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.LITTLE_CODER_MODELS_FILE) return env.LITTLE_CODER_MODELS_FILE;
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "little-coder", "models.json");
  const home = env.HOME || env.USERPROFILE;
  if (home) return join(home, ".config", "little-coder", "models.json");
  return undefined;
}

function parseModelsFile(raw: string): ModelsFile {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || !parsed.providers || typeof parsed.providers !== "object") {
    throw new Error("expected top-level { providers: { ... } }");
  }
  const providers = parsed.providers as Record<string, ProviderEntry>;
  for (const [name, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.models)) continue;
    entry.models = entry.models.map((m, i) => fillModelDefaults(m, name, i));
  }
  return parsed as ModelsFile;
}

/**
 * Fill in defaults for optional model fields that pi requires downstream.
 * pi's `registerProvider` path stores model entries verbatim, so a user
 * override that omits e.g. `cost` ends up with `model.cost === undefined`,
 * and the model registry's per-model override path crashes with
 * "Cannot read properties of undefined (reading 'input')" (issue #36) when
 * it tries to read `model.cost.input`. Filling the same defaults pi uses
 * for built-in models means a minimal user entry — just an id — works.
 *
 * The `id` field is the only true requirement. We throw with a precise
 * pointer when it's missing so the caller can route this to the source-list
 * diagnostics rather than crashing pi.
 */
export function fillModelDefaults(m: any, providerName: string, index: number): ProviderModelEntry {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || m.id.length === 0) {
    throw new Error(`provider '${providerName}' model at index ${index}: missing or invalid "id"`);
  }
  const defaults = {
    name: m.id,
    reasoning: false,
    input: ["text"] as ("text" | "image")[],
    contextWindow: 32768,
    maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return { ...defaults, ...m };
}

function readIfPresent(path: string): { kind: "ok"; data: ModelsFile } | { kind: "missing" } | { kind: "invalid"; error: string } {
  if (!existsSync(path)) return { kind: "missing" };
  try {
    const raw = readFileSync(path, "utf-8");
    return { kind: "ok", data: parseModelsFile(raw) };
  } catch (err) {
    return { kind: "invalid", error: err instanceof Error ? err.message : String(err) };
  }
}

export function applyEnvOverrides(providers: Record<string, ProviderEntry>, env: NodeJS.ProcessEnv = process.env): Record<string, ProviderEntry> {
  const out: Record<string, ProviderEntry> = {};
  const litellmBaseUrl = resolveLiteLLMBaseUrl(env);
  for (const [name, entry] of Object.entries(providers)) {
    if (name === "litellm") {
      const baseUrl = litellmBaseUrl ?? (entry.baseUrl ? normalizeOpenAIBaseUrl(entry.baseUrl) : DEFAULT_LITELLM_BASE_URL);
      out[name] = baseUrl !== entry.baseUrl ? { ...entry, baseUrl } : entry;
      continue;
    }
    const envVar = LEGACY_BASE_URL_ENV[name];
    if (envVar && env[envVar]) {
      out[name] = { ...entry, baseUrl: env[envVar]! };
    } else {
      out[name] = entry;
    }
  }
  // Activate native LiteLLM provider automatically when any LITELLM_* env knob
  // is configured, without adding clutter or port-4000 probes for users who do
  // not run LiteLLM (issue #132).
  if (!out.litellm && (litellmBaseUrl || env.LITELLM_API_KEY?.trim())) {
    out.litellm = {
      api: "openai-completions",
      baseUrl: litellmBaseUrl ?? DEFAULT_LITELLM_BASE_URL,
      apiKey: env.LITELLM_API_KEY?.trim() ? "$LITELLM_API_KEY" : "noop",
      models: [],
    };
  }
  return out;
}

/**
 * Merge: user file's providers fully replace package providers with the same
 * key. Providers only in the user file are added. Providers only in the
 * package default are kept. (We deliberately avoid deep per-model merging —
 * the user redeclares the whole provider entry if they want to change it,
 * which is far less surprising than "your override silently inherited fields
 * from a future package release.")
 */
export function mergeProviders(
  pkgDefault: Record<string, ProviderEntry>,
  userOverride: Record<string, ProviderEntry> | undefined,
): Record<string, ProviderEntry> {
  if (!userOverride) return { ...pkgDefault };
  return { ...pkgDefault, ...userOverride };
}

/**
 * Load the package default models.json + (optionally) the user override file,
 * apply env-var baseUrl overrides for the legacy providers, and return the
 * merged provider map plus diagnostics for each source.
 */
export function loadProviders(pkgRoot: string, env: NodeJS.ProcessEnv = process.env): LoadResult {
  const sources: LoadResult["sources"] = [];
  const defaultPath = join(pkgRoot, "models.json");
  const defaultRead = readIfPresent(defaultPath);
  let pkgDefault: Record<string, ProviderEntry> = {};
  let pkgDefaultRef: string | undefined;
  if (defaultRead.kind === "ok") {
    pkgDefault = defaultRead.data.providers;
    pkgDefaultRef = typeof defaultRead.data.default === "string" ? defaultRead.data.default : undefined;
    sources.push({ path: defaultPath, status: "ok" });
  } else if (defaultRead.kind === "missing") {
    sources.push({ path: defaultPath, status: "missing" });
  } else {
    sources.push({ path: defaultPath, status: "invalid", error: defaultRead.error });
  }

  const overridePath = resolveOverridePath(env);
  let userOverride: Record<string, ProviderEntry> | undefined;
  let userDefault: string | undefined;
  if (overridePath) {
    const userRead = readIfPresent(overridePath);
    if (userRead.kind === "ok") {
      userOverride = userRead.data.providers;
      userDefault = typeof userRead.data.default === "string" ? userRead.data.default : undefined;
      sources.push({ path: overridePath, status: "ok" });
    } else if (userRead.kind === "missing") {
      sources.push({ path: overridePath, status: "missing" });
    } else {
      sources.push({ path: overridePath, status: "invalid", error: userRead.error });
    }
  }

  const merged = mergeProviders(pkgDefault, userOverride);
  const withEnv = applyEnvOverrides(merged, env);
  return { providers: withEnv, sources, defaultRef: userDefault ?? pkgDefaultRef };
}

// ── live context-window detection (llama.cpp /props) ────────────────────────
// little-coder budgets against the model's registered contextWindow. Rather than
// trust the static value in models.json, we ask a running llama.cpp server for
// its actual n_ctx at startup, so a `-c 131072` server shows 128k instead of the
// declared default. Best-effort: any failure falls back to the declared window.

/** Derive the llama.cpp `/props` URL from an OpenAI-style baseUrl. llama-server
 *  serves /props at the server ROOT, not under /v1 (which 404s), so strip a
 *  trailing /v1 (and any trailing slash) before appending /props. */
export function propsUrlFor(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${root}/props`;
}

/** Pull the context window (n_ctx) out of a llama.cpp /props response. It lives
 *  at default_generation_settings.n_ctx (the per-slot window — exactly what one
 *  conversation can use); some builds also expose a top-level n_ctx. Returns
 *  undefined when absent or not a positive number. */
export function contextWindowFromProps(json: unknown): number | undefined {
  const j = json as { default_generation_settings?: { n_ctx?: unknown }; n_ctx?: unknown } | null;
  const n = Number(j?.default_generation_settings?.n_ctx ?? j?.n_ctx);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Re-stamp every model with a new context window (keeps all other fields).
 *
 *  Correct for a DIRECT llama.cpp server, which serves exactly one model, so
 *  its `/props` n_ctx is that model's window and there is nothing else to get
 *  wrong. Behind a router it is not: see `withPerModelContextWindows`. */
export function withContextWindow(
  models: ProviderModelEntry[],
  contextWindow: number,
): ProviderModelEntry[] {
  return models.map((m) => ({ ...m, contextWindow }));
}

/** Re-stamp each model with ITS OWN window, read from a router's `/v1/models`
 *  listing; a model the listing does not know keeps its declared window.
 *
 *  Issue #121 (@araujoigor): a llama-swap setup with 64k / 128k / 256k presets
 *  of the same model got ONE probed number stamped onto all of them by
 *  `withContextWindow`, so the 128k and 256k entries registered as 64k and
 *  compacted far too early. The window is not a readout: it drives read-guard
 *  truncation and the whole context budget. Nothing was logged either, because
 *  the probe "succeeded". Per-model data was in the listing the whole time.
 *
 *  Deliberately no blanket fallback: a router that cannot tell us a model's
 *  window leaves the declared value in place, which is a number the user chose,
 *  rather than another model's measurement. */
export function withPerModelContextWindows(
  models: ProviderModelEntry[],
  listJson: unknown,
): ProviderModelEntry[] {
  return models.map((m) => {
    const own = contextWindowFromModelList(listJson, m.id);
    return own ? { ...m, contextWindow: own } : m;
  });
}

/** True when a `/v1/models` listing describes a ROUTER (more than one model
 *  served) rather than an ordinary single-model llama.cpp server. The same
 *  test model discovery uses, so the two can never disagree about what a
 *  router is. */
export function isRouterListing(json: unknown): boolean {
  const data = (json as { data?: unknown[] } | null)?.data;
  return Array.isArray(data) && data.length > 1;
}

/** Human "Nk" label for a context window. llama.cpp n_ctx values are ×1024
 *  multiples, so dividing by 1024 yields the clean numbers users expect
 *  (131072 → "128k", 32768 → "32k"). */
export function formatContextWindow(n: number): string {
  return `${Math.round(n / 1024)}k`;
}

/** Decide whether a freshly probed window warrants a re-register + notice.
 *  Returns the `{ from, to }` transition, or null when nothing should change —
 *  the probe failed (undefined) or it matches the already-registered window.
 *  Pure so the swap-time logic is unit-testable without a pi runtime. */
export function windowChange(
  registeredCtx: number | undefined,
  probed: number | undefined,
): { from: number | undefined; to: number } | null {
  if (!probed || probed === registeredCtx) return null;
  return { from: registeredCtx, to: probed };
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** models.json stores apiKey as an ENV_VAR_NAME (or pi's `$ENV_VAR` /
 *  `${ENV_VAR}` interpolation syntax); a bare value that names no env var is
 *  treated as a literal key (llama-swap setups often paste the raw key).
 *  Returns undefined when nothing usable is set. */
export function resolveApiKey(configured: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!configured) return undefined;
  const dollar = configured.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/);
  if (dollar) {
    const value = env[dollar[1] ?? dollar[2]];
    return value ? value : undefined;
  }
  return env[configured] ?? configured;
}

/** Translate models.json's bare ENV_VAR_NAME convention into pi's `$ENV_VAR`
 *  interpolation syntax when that env var is set, so pi resolves the secret
 *  rather than sending the literal variable name. Values already using `$VAR`
 *  or `!cmd`, or unset local placeholders, pass through unchanged. */
export function providerApiKeyForPi(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!configured || configured.startsWith("$") || configured.startsWith("!")) return configured;
  if (ENV_VAR_NAME_RE.test(configured) && env[configured]) {
    return `$${configured}`;
  }
  return configured;
}

export interface ProbeDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  url?: string;
  /** Sent as a Bearer token — /props sits behind the server's --api-key
   *  middleware (llama.cpp and llama-swap), so an unauthenticated probe
   *  gets 401 {"error":{"message":"Invalid API Key",...}} and the caller
   *  silently falls back to the declared context window. */
  apiKey?: string;
}

/** Ask a llama.cpp server for its live context window via /props. Returns
 *  undefined on ANY failure (server down, no /props, non-JSON, timeout) so the
 *  caller falls back to the declared window — never throws, never blocks beyond
 *  timeoutMs. */
export async function probeContextWindow(baseUrl: string, deps: ProbeDeps = {}): Promise<number | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const url = deps.url ?? propsUrlFor(baseUrl);
  const timeoutMs = deps.timeoutMs ?? 1500;
  const headers: Record<string, string> = {};
  if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers });
    if (!res.ok) return undefined;
    return contextWindowFromProps(await res.json());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Router-mode fallback. llama-swap answers root /props itself ("role":"router",
 *  default_generation_settings.n_ctx = 0), so the /props probe finds nothing.
 *  Its /v1/models listing DOES carry per-model data: meta.n_ctx once the model
 *  is loaded, otherwise --ctx-size in the recorded launch args. Returns
 *  undefined when nothing usable is found. */
export function contextWindowFromModelList(json: unknown, modelId?: string): number | undefined {
  const j = json as { data?: any[] } | null;
  const models = Array.isArray(j?.data) ? j.data : [];
  const pick =
    (modelId ? models.find((m) => m && m.id === modelId) : undefined) ??
    (models.length === 1 ? models[0] : undefined);
  if (!pick) return undefined;
  const metaN = Number(pick.meta?.n_ctx);
  if (Number.isFinite(metaN) && metaN > 0) return metaN;
  const args: string[] = Array.isArray(pick.status?.args) ? pick.status.args : [];
  const i = args.indexOf("--ctx-size");
  const fromArgs = i >= 0 ? Number(args[i + 1]) : NaN;
  return Number.isFinite(fromArgs) && fromArgs > 0 ? fromArgs : undefined;
}

/** Probe the router's /v1/models for the live context window of one model.
 *  The key is sent even though llama.cpp leaves this endpoint open — a
 *  self-hosted reverse proxy in front may still require it.
 *  Same best-effort contract as probeContextWindow: never throws. */
export async function probeContextWindowViaModels(
  baseUrl: string,
  deps: ProbeDeps & { modelId?: string } = {},
): Promise<number | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const headers: Record<string, string> = {};
  if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? 1500);
  try {
    const res = await fetchImpl(`${root}/v1/models`, { signal: ctrl.signal, headers });
    if (!res.ok) return undefined;
    return contextWindowFromModelList(await res.json(), deps.modelId);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Every model a router-mode endpoint actually serves, as registry entries.
 *
 *  models.json is a curated list of models little-coder knows how to talk to.
 *  Behind a router (llama-swap, `llama-server --models-preset`) the endpoint
 *  serves whatever presets the user configured, and those ids are not in
 *  models.json, so `--list-models` never showed them and selecting one failed
 *  with "model not found" (issue #112, @NoelJacob: 13 presets on the server,
 *  none of them listed).
 *
 *  Deliberately returns nothing for a SINGLE-model listing. That is the
 *  ordinary local case, where models.json's friendly alias (`qwen3.6-35b-a3b`)
 *  is the name the user wants, and adding the raw served id next to it
 *  (`Qwen3.6-35B-A3B-UD-Q4_K_M.gguf`) would be duplicate noise for everyone.
 *  More than one model IS a router, which is exactly the case this exists for.
 *
 *  `declared` ids are never shadowed: discovery only ADDS. */
export function discoveredModels(
  json: unknown,
  declared: ReadonlyArray<{ id: string }>,
  fallbackWindow: number,
): ProviderModelEntry[] {
  const j = json as { data?: any[] } | null;
  const models = Array.isArray(j?.data) ? j.data : [];
  if (models.length < 2) return [];
  const known = new Set(declared.map((m) => m.id));
  const out: ProviderModelEntry[] = [];
  for (const m of models) {
    const id = typeof m?.id === "string" ? m.id : "";
    if (!id || known.has(id)) continue;
    known.add(id);
    // Reuse the same defaults a models.json entry gets, so a discovered model
    // is shaped exactly like a declared one.
    out.push(
      fillModelDefaults(
        { id, contextWindow: contextWindowFromModelList({ data: [m] }, id) ?? fallbackWindow },
        "llamacpp",
        out.length,
      ),
    );
  }
  return out;
}

/** Fetch <root>/v1/models and turn it into registry entries. Best-effort. */
export async function probeServedModels(
  baseUrl: string,
  declared: ReadonlyArray<{ id: string }>,
  fallbackWindow: number,
  deps: ProbeDeps = {},
): Promise<ProviderModelEntry[]> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const headers: Record<string, string> = {};
  if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? 1500);
  try {
    const res = await fetchImpl(`${root}/v1/models`, { signal: ctrl.signal, headers });
    if (!res.ok) return [];
    return discoveredModels(await res.json(), declared, fallbackWindow);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch `<root>/v1/models` and return the parsed JSON, or undefined on any
 *  failure. The derivations over it (`contextWindowFromModelList`,
 *  `withPerModelContextWindows`, `discoveredModels`) are pure, so one fetch
 *  now answers what used to cost three round trips against the same endpoint. */
export async function fetchModelList(baseUrl: string, deps: ProbeDeps = {}): Promise<unknown | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const headers: Record<string, string> = {};
  if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? 1500);
  try {
    const res = await fetchImpl(`${root}/v1/models`, { signal: ctrl.signal, headers });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Try /props first (direct llama.cpp), then /v1/models (router mode). */
export async function probeContextWindowAuto(
  baseUrl: string,
  deps: ProbeDeps & { modelId?: string } = {},
): Promise<number | undefined> {
  return (await probeContextWindow(baseUrl, deps)) ?? (await probeContextWindowViaModels(baseUrl, deps));
}

// ── LiteLLM proxy discovery (issue #132) ────────────────────────────────────
// LiteLLM proxies expose models dynamically at `<root>/model/info` (rich
// metadata: context window, max output, vision, reasoning, token costs) and
// `<root>/v1/models` (OpenAI-compatible listing scoped to the caller's virtual
// key). Both probes are best-effort and never throw.

/** Derive the LiteLLM `/model/info` URL from an OpenAI-style baseUrl. */
export function liteLLMModelInfoUrlFor(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${root}/model/info`;
}

/** Fetch `<root>/model/info` from a LiteLLM proxy, returning the parsed JSON
 *  or undefined on any failure (401/403 on restricted virtual keys, server
 *  down, timeout). */
export async function fetchLiteLLMModelInfo(baseUrl: string, deps: ProbeDeps = {}): Promise<unknown | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const headers: Record<string, string> = {};
  if (deps.apiKey) headers.Authorization = `Bearer ${deps.apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? 1500);
  try {
    const res = await fetchImpl(liteLLMModelInfoUrlFor(baseUrl), { signal: ctrl.signal, headers });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function positiveNumber(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function costPerMillion(perToken: unknown): number {
  const n = positiveNumber(perToken);
  if (n === undefined) return 0;
  return Number((n * 1_000_000).toPrecision(12));
}

/** Build the LiteLLM model catalog by merging user-declared models with live
 *  responses from `/model/info` and `/v1/models`.
 *
 *  - Declared models (from user `models.json`) come first and are never shadowed.
 *  - When `/v1/models` succeeds, its ids define the models authorized for the
 *    caller's virtual key; `/model/info` enriches them with context window,
 *    max output tokens, vision/reasoning capabilities, and per-million costs,
 *    while filtering out non-chat deployments (embeddings, audio, rerank, etc.).
 *  - When `/v1/models` is unavailable, `/model/info` chat models are used directly.
 *  - Unlike local `llamacpp`, even a single model from LiteLLM is registered,
 *    because LiteLLM routes strictly by exact model id. */
export function discoverLiteLLMModels(
  declared: ReadonlyArray<ProviderModelEntry>,
  infoJson: unknown,
  listJson: unknown,
  fallbackWindow = 32768,
): ProviderModelEntry[] {
  const infoItems = Array.isArray((infoJson as { data?: unknown[] } | null)?.data)
    ? (infoJson as { data: any[] }).data
    : [];
  const infoById = new Map<string, ProviderModelEntry>();
  const nonChatIds = new Set<string>();

  for (const item of infoItems) {
    const id = typeof item?.model_name === "string" ? item.model_name.trim() : "";
    if (!id || infoById.has(id) || nonChatIds.has(id)) continue;
    const mi = item?.model_info && typeof item.model_info === "object" ? item.model_info : {};
    const mode = typeof mi.mode === "string" ? mi.mode.trim().toLowerCase() : "";
    if (mode && mode !== "chat") {
      nonChatIds.add(id);
      continue;
    }
    const contextWindow = positiveNumber(mi.max_input_tokens) ?? fallbackWindow;
    const maxTokens = positiveNumber(mi.max_output_tokens) ?? positiveNumber(mi.max_tokens) ?? 4096;
    const reasoning = mi.supports_reasoning === true;
    const input: ("text" | "image")[] = mi.supports_vision === true ? ["text", "image"] : ["text"];
    const cost = {
      input: costPerMillion(mi.input_cost_per_token),
      output: costPerMillion(mi.output_cost_per_token),
      cacheRead: costPerMillion(mi.cache_read_input_token_cost),
      cacheWrite: costPerMillion(mi.cache_creation_input_token_cost),
    };
    infoById.set(
      id,
      fillModelDefaults({ id, name: id, reasoning, input, contextWindow, maxTokens, cost }, "litellm", infoById.size),
    );
  }

  const listItems = Array.isArray((listJson as { data?: unknown[] } | null)?.data)
    ? (listJson as { data: any[] }).data
    : [];
  const listIds: string[] = [];
  const seenList = new Set<string>();
  for (const item of listItems) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seenList.has(id)) continue;
    seenList.add(id);
    listIds.push(id);
  }

  const out: ProviderModelEntry[] = [...declared];
  const known = new Set(declared.map((m) => m.id));

  if (listIds.length > 0) {
    for (const id of listIds) {
      if (known.has(id) || nonChatIds.has(id)) continue;
      known.add(id);
      const enriched = infoById.get(id);
      out.push(enriched ?? fillModelDefaults({ id, contextWindow: fallbackWindow }, "litellm", out.length));
    }
  } else {
    for (const [id, entry] of infoById) {
      if (known.has(id)) continue;
      known.add(id);
      out.push(entry);
    }
  }

  return out;
}
