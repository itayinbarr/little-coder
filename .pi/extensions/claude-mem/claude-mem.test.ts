import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import setupClaudeMem, {
  CLAUDE_MEM_MCP_TRANSPORTS,
  CLAUDE_MEM_USER_AGENT,
  ClaudeMemClient,
  buildClaudeMemSkillCard,
  deriveProjectName,
  redactSecrets,
  resolveExtensionConfig,
  scrubPrivateTags,
  validateWorkerUrl,
} from "./index.ts";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

describe("claude-mem pi extension", () => {
  let server: http.Server;
  let baseUrl: string;
  let captured: CapturedRequest[] = [];
  let handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

  beforeAll(async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        captured.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        });
        handler(req, res, body);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("is disabled by default and registers zero tools or network calls", async () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const handlers: Record<string, any> = {};
    setupClaudeMem({
      registerTool: (t: any) => tools.push(t.name),
      registerCommand: (name: string) => commands.push(name),
      on: (name: string, fn: any) => {
        handlers[name] = fn;
      },
    } as any);

    expect(tools).toEqual([]);
    expect(commands).toEqual(["claude-mem"]);
    const turnResult = await handlers.before_agent_start({
      prompt: "remember previous architecture decision",
      systemPrompt: "BASE",
      systemPromptOptions: { littleCoder: { skillTokenBudget: 300 } },
    });
    expect(turnResult).toBeUndefined();

    const cfg = resolveExtensionConfig({}, {});
    expect(cfg.enabled).toBe(false);
    expect(cfg.allowSave).toBe(false);

    const disabledClient = new ClaudeMemClient({ baseUrl });
    const countBefore = captured.length;
    const res = await disabledClient.health();
    expect(res.ok).toBe(false);
    expect(res.refused).toBe(true);
    expect(captured.length).toBe(countBefore);
  });

  it("stays within skill_token_budget (~300 tokens) and preserves KV cache via _shared/inject", async () => {
    const tools: string[] = [];
    const handlers: Record<string, any> = {};
    setupClaudeMem(
      {
        registerTool: (t: any) => tools.push(t.name),
        registerCommand: () => {},
        on: (name: string, fn: any) => {
          handlers[name] = fn;
        },
      } as any,
      { enabled: true, baseUrl },
    );

    expect(tools).toEqual([
      "claude_mem_search",
      "claude_mem_timeline",
      "claude_mem_get_observations",
      "claude_mem_save",
    ]);

    const card = buildClaudeMemSkillCard(300);
    expect(Math.ceil(card.length / 3.5)).toBeLessThanOrEqual(300);
    expect(card).toContain("claude_mem_search");

    const first = await handlers.before_agent_start({
      prompt: "check prior decision",
      systemPrompt: "BASE",
      systemPromptOptions: { littleCoder: { skillTokenBudget: 300 } },
    });
    expect(first?.systemPrompt).toBeUndefined();
    expect(first?.message?.customType).toBe("lc-claude-mem");
    expect(first?.message?.display).toBe(false);

    const second = await handlers.before_agent_start({
      prompt: "next turn",
      systemPrompt: "BASE",
      systemPromptOptions: { littleCoder: { skillTokenBudget: 300 } },
    });
    expect(second).toBeUndefined();
  });

  it("pins verified MCP transports", () => {
    expect(CLAUDE_MEM_MCP_TRANSPORTS.stdio).toEqual({
      command: "npx",
      args: ["-y", "claude-mem@17.18.1", "mcp"],
    });
    expect(CLAUDE_MEM_MCP_TRANSPORTS.hostedHttp).toEqual({
      url: "https://cmem.ai/api/mcp",
      oauthRegisterUrl: "https://cmem.ai/oauth/register",
    });
  });

  it("validates loopback URLs and requires https when allowRemote is opted in", () => {
    expect(validateWorkerUrl("http://127.0.0.1:37777/")).toBe("http://127.0.0.1:37777");
    expect(validateWorkerUrl("http://localhost:37777")).toBe("http://localhost:37777");
    expect(validateWorkerUrl("http://[::1]:37777")).toBe("http://[::1]:37777");
    expect(validateWorkerUrl("http://[::ffff:127.0.0.1]:37777")).toBe("http://[::ffff:7f00:1]:37777");
    expect(() => validateWorkerUrl("http://[::ffff:10.0.0.1]:37777")).toThrow();
    expect(() => validateWorkerUrl("http://0.0.0.0:37777")).toThrow();

    expect(() => validateWorkerUrl("http://example.com:37777")).toThrow();
    expect(() => validateWorkerUrl("http://example.com:37777", true)).toThrow();
    expect(validateWorkerUrl("https://cmem.example.com", true)).toBe("https://cmem.example.com");
    expect(() => validateWorkerUrl("http://user:pass@127.0.0.1:37777")).toThrow();
    expect(() => validateWorkerUrl("http://127.0.0.1:37777\r\nX-Test: 1")).toThrow();
  });

  it("omits auth headers on /api/health and sends User-Agent without browser CORS headers", async () => {
    captured = [];
    const client = new ClaudeMemClient({
      enabled: true,
      baseUrl,
      project: "proj-a",
      token: "secret-token-123",
    });

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(captured[0].url).toBe("/api/health");
    expect(captured[0].headers["user-agent"]).toBe(CLAUDE_MEM_USER_AGENT);
    expect(captured[0].headers["x-claude-mem-token"]).toBeUndefined();
    expect(captured[0].headers["authorization"]).toBeUndefined();
    expect(captured[0].headers["origin"]).toBeUndefined();
    expect(captured[0].headers["referer"]).toBeUndefined();
    expect(captured[0].headers["sec-fetch-mode"]).toBeUndefined();
  });

  it("maps obs_type vs type on /api/search and filters cross-project rows", async () => {
    captured = [];
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          observations: [
            { id: 1, project: "proj-a", title: "Valid obs" },
            { id: 2, project: "proj-other", title: "Leak obs" },
            { id: 3, project: null, title: "Null obs" },
          ],
          sessions: [{ id: "s1", project: "proj-a" }],
          prompts: [{ id: "p1", project: "proj-other" }],
          totalResults: 99,
        }),
      );
    };

    const client = new ClaudeMemClient({
      enabled: true,
      baseUrl,
      project: "proj-a",
      token: "tok-1",
    });
    const res = await client.search({
      query: "auth",
      obsType: "decision",
      kind: "observation",
      limit: 5,
      offset: 0,
    });

    expect(res.ok).toBe(true);
    expect(captured[0].url).toContain("/api/search?");
    expect(captured[0].url).toContain("format=json");
    expect(captured[0].url).toContain("obs_type=decision");
    expect(captured[0].url).toContain("type=observation");
    expect(captured[0].headers["x-claude-mem-token"]).toBe("tok-1");
    expect(captured[0].headers["authorization"]).toBe("Bearer tok-1");
    expect(res.data?.observations).toHaveLength(1);
    expect(res.data?.sessions).toHaveLength(1);
    expect(res.data?.prompts).toHaveLength(0);
    expect(res.data?.totalResults).toBe(2);
  });

  it("handles semanticSearch short-circuit, <3-char fallback, and error propagation", async () => {
    captured = [];
    const client = new ClaudeMemClient({ enabled: true, baseUrl, project: "proj-a" });

    const blank = await client.semanticSearch({ query: "   " });
    expect(blank.ok).toBe(true);
    expect(blank.skipped).toBe(true);
    expect(captured).toHaveLength(0);

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: 10, project: "proj-a" }]));
    };
    const twoChar = await client.semanticSearch({ query: "db" });
    expect(twoChar.ok).toBe(true);
    expect(captured[0].method).toBe("GET");
    expect(captured[0].url).toContain("/api/search?");

    const threeChar = await client.semanticSearch({ query: "sql", limit: 3 });
    expect(threeChar.ok).toBe(true);
    expect(captured[1].method).toBe("POST");
    expect(captured[1].url).toBe("/api/context/semantic");
    expect(JSON.parse(captured[1].body)).toEqual({ q: "sql", project: "proj-a", limit: 3 });

    handler = (_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
    };
    const failedFallback = await client.semanticSearch({ query: "db" });
    expect(failedFallback.ok).toBe(false);
    expect(failedFallback.offline).toBe(true);
  });

  it("enforces anchor XOR query, isError, and User Prompt filtering on /api/timeline", async () => {
    captured = [];
    const client = new ClaudeMemClient({ enabled: true, baseUrl, project: "proj-a" });

    const both = await client.timeline({ anchor: 1, query: "x" });
    expect(both.ok).toBe(false);
    const neither = await client.timeline({});
    expect(neither.ok).toBe(false);
    expect(captured).toHaveLength(0);

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ isError: true, content: [{ type: "text", text: "ignored" }] }));
    };
    const errRes = await client.timeline({ anchor: 42 });
    expect(errRes.ok).toBe(false);

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          observations: [
            { id: 41, project: "proj-a", title: "Obs 41" },
            { id: 99, project: "other-proj", title: "Obs 99" },
          ],
          content: [
            { type: "text", text: "### User Prompt #123\n- #41 Keep\n- #43 Also keep" },
          ],
        }),
      );
    };
    const okRes = await client.timeline({ query: "routing" });
    expect(okRes.ok).toBe(true);
    expect(okRes.data?.observationIds).toEqual([41, 43]);
    expect(okRes.data?.observations).toHaveLength(1);
  });

  it("sends countAccess: false on /api/observations/batch and filters by project", async () => {
    captured = [];
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          observations: [
            { id: 1, project: "proj-a", text: "ok" },
            { id: 2, project: "proj-b", text: "drop" },
          ],
        }),
      );
    };
    const client = new ClaudeMemClient({ enabled: true, baseUrl, project: "proj-a" });
    const res = await client.getObservationsBatch({ ids: [1, 2] });
    expect(res.ok).toBe(true);
    expect(JSON.parse(captured[0].body)).toEqual({
      ids: [1, 2],
      project: "proj-a",
      countAccess: false,
    });
    expect(res.data?.observations).toEqual([{ id: 1, project: "proj-a", text: "ok" }]);
  });

  it("refuses save by default, scrubs <private> + secrets, and checks 2xx refusal flags", async () => {
    captured = [];
    const defaultClient = new ClaudeMemClient({ enabled: true, baseUrl, project: "proj-a" });
    const denied = await defaultClient.saveMemory({ text: "hello" });
    expect(denied.ok).toBe(false);
    expect(denied.refused).toBe(true);
    expect(captured).toHaveLength(0);

    const saveClient = new ClaudeMemClient({
      enabled: true,
      baseUrl,
      project: "proj-a",
      allowSave: true,
    });
    const emptyAfterScrub = await saveClient.saveMemory({ text: "<private>only secret</private>" });
    expect(emptyAfterScrub.ok).toBe(false);
    expect(emptyAfterScrub.refused).toBe(true);
    expect(captured).toHaveLength(0);

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, saved: false }));
    };
    const bodyRefused = await saveClient.saveMemory({
      text: "Keep Bearer tok_1234567890 and sk-abcdef1234567890 <private>hidden</private>",
      title: "ghp_1234567890abcdef",
      metadata: { "Authorization: Bearer abc.def.ghi": "-----BEGIN PRIVATE KEY-----\nabc" },
    });
    expect(bodyRefused.ok).toBe(false);
    expect(bodyRefused.refused).toBe(true);
    const sent = JSON.parse(captured[0].body);
    expect(sent.text).toBe("Keep Bearer [REDACTED] and [REDACTED_KEY]");
    expect(sent.title).toBe("[REDACTED_KEY]");
    expect(sent.metadata).toEqual({ "Authorization: Bearer [REDACTED]": "[REDACTED_PRIVATE_KEY]" });
  });

  it("scrubs nested/quoted/stray/unclosed <private> tags in <10ms on 5,000 malformed tokens", () => {
    expect(
      scrubPrivateTags('a<private x="1>2">b<private>c</private>d</private>e</private>f'),
    ).toEqual({ text: "aef", failed: false });
    expect(scrubPrivateTags("keep <private unclosed secret")).toEqual({
      text: "keep ",
      failed: false,
    });
    expect(scrubPrivateTags("x", 0)).toEqual({ text: "", failed: true });

    const adversarial = "<private ".repeat(5000);
    const start = performance.now();
    const res = scrubPrivateTags(adversarial);
    const elapsedMs = performance.now() - start;
    expect(res).toEqual({ text: "", failed: false });
    expect(elapsedMs).toBeLessThan(10);

    const redacted = redactSecrets({
      a: "AIzaSyA1234567890bcde",
      b: "AKIAIOSFODNN7EXAMPLE",
      c: "xoxb-1234567890-abcdef",
      d: "github_pat_1234567890abcdef",
      e: "task-1234567890abcdef",
    });
    expect(redacted).toEqual({
      a: "[REDACTED_KEY]",
      b: "[REDACTED_KEY]",
      c: "[REDACTED_KEY]",
      d: "[REDACTED_KEY]",
      e: "task-1234567890abcdef",
    });
  });

  it("blocks 3xx redirects, oversized responses, truncated streams, and project mismatches", async () => {
    const client = new ClaudeMemClient({
      enabled: true,
      baseUrl,
      project: "locked-proj",
      maxResponseBytes: 128,
    });

    const mismatch = await client.search({ query: "x", project: "other-proj" });
    expect(mismatch.ok).toBe(false);

    const derived = deriveProjectName("/tmp/my-repo");
    expect(derived).toMatch(/^my-repo-[0-9a-f]{8}$/);

    handler = (_req, res) => {
      res.writeHead(302, { Location: "http://127.0.0.1:1/steal" });
      res.end();
    };
    const redir = await client.health();
    expect(redir.ok).toBe(false);
    expect(redir.status).toBe(302);

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.end("short");
    };
    const truncated = await client.health();
    expect(truncated.ok).toBe(false);
    expect(truncated.offline).toBe(true);

    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("x".repeat(256));
    };
    const oversized = await client.health();
    expect(oversized.ok).toBe(false);
  });

  it("handles array batch responses, 2xx success/ok refusal flags, offline ports, and tool handlers", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          { id: 7, project: "proj-a", text: "keep" },
          { id: 8, project: "proj-b", text: "drop" },
        ]),
      );
    };
    const client = new ClaudeMemClient({
      enabled: true,
      baseUrl,
      project: "proj-a",
      allowSave: true,
    });
    const batchArr = await client.getObservationsBatch({ ids: [7, 8] });
    expect(batchArr.ok).toBe(true);
    expect(batchArr.data?.observations).toEqual([{ id: 7, project: "proj-a", text: "keep" }]);

    for (const payload of [{ success: false }, { ok: false }]) {
      handler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      const refused = await client.saveMemory({ text: "valid note" });
      expect(refused.ok).toBe(false);
      expect(refused.refused).toBe(true);
    }

    // Closed port degrades gracefully with offline: true.
    const tmpServer = http.createServer();
    await new Promise<void>((r) => tmpServer.listen(0, "127.0.0.1", r));
    const closedPort = (tmpServer.address() as AddressInfo).port;
    await new Promise<void>((r) => tmpServer.close(() => r()));
    const offlineClient = new ClaudeMemClient({
      enabled: true,
      baseUrl: `http://127.0.0.1:${closedPort}`,
      project: "proj-a",
    });
    const down = await offlineClient.health();
    expect(down.ok).toBe(false);
    expect(down.offline).toBe(true);

    // Exercise registered Pi tool execute handlers end-to-end against loopback mock.
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            { id: 50, project: "proj-a", title: "Valid item" },
            { id: 51, project: "other", title: "Cross-project item" },
          ],
          content: [{ type: "text", text: "Inline User Prompt #456 and obs #52" }],
        }),
      );
    };
    const tools = new Map<string, any>();
    setupClaudeMem(
      {
        registerTool: (t: any) => tools.set(t.name, t),
        registerCommand: () => {},
        on: () => {},
      } as any,
      { enabled: true, baseUrl, project: "proj-a" },
    );
    const tlOut = await tools.get("claude_mem_timeline").execute("t1", { query: "test" });
    const parsedTl = JSON.parse(tlOut.content[0].text);
    expect(parsedTl.ok).toBe(true);
    expect(parsedTl.data.observationIds).toEqual([50, 52]);
  });

  it("fixes case-insensitive redaction, /claude-mem on lifecycle, timeline cross-project exclusion, env lock, pass-exhaustion abort, and codepoint length", async () => {
    // 1. Uppercase / mixed-case API keys
    const mixed = redactSecrets({
      skUpper: "SK-ABCDEF1234567890",
      ghUpper: "GHP_1234567890ABCDEF",
      patMixed: "GitHub_Pat_1234567890abcdef",
      aizaLower: "aizaSyA1234567890bcde",
      akiaLower: "akiaiosfodnn7example",
      xoxUpper: "XOXB-1234567890-ABCDEF",
      safe: "task-1234567890abcdef",
    });
    expect(mixed).toEqual({
      skUpper: "[REDACTED_KEY]",
      ghUpper: "[REDACTED_KEY]",
      patMixed: "[REDACTED_KEY]",
      aizaLower: "[REDACTED_KEY]",
      akiaLower: "[REDACTED_KEY]",
      xoxUpper: "[REDACTED_KEY]",
      safe: "task-1234567890abcdef",
    });

    // 2. /claude-mem on lifecycle consistency:
    //    When started disabled (no tools registered), /claude-mem on does NOT advertise unregistered tools.
    const disabledCommands: Record<string, any> = {};
    const disabledHandlers: Record<string, any> = {};
    const notifications: string[] = [];
    setupClaudeMem(
      {
        registerTool: () => {},
        registerCommand: (name: string, def: any) => {
          disabledCommands[name] = def;
        },
        on: (name: string, fn: any) => {
          disabledHandlers[name] = fn;
        },
      } as any,
      { enabled: false, baseUrl },
    );
    await disabledCommands["claude-mem"].handler("on", {
      ui: { notify: (msg: string) => notifications.push(msg) },
    });
    expect(notifications[0]).toContain("not registered at startup");
    const afterOn = await disabledHandlers.before_agent_start({
      prompt: "check prior decision",
      systemPrompt: "BASE",
      systemPromptOptions: { littleCoder: { skillTokenBudget: 300 } },
    });
    expect(afterOn).toBeUndefined();

    //    When started enabled, /claude-mem off disables injection/tools and /claude-mem on re-enables them.
    const enabledTools = new Map<string, any>();
    const enabledCommands: Record<string, any> = {};
    const enabledHandlers: Record<string, any> = {};
    setupClaudeMem(
      {
        registerTool: (t: any) => enabledTools.set(t.name, t),
        registerCommand: (name: string, def: any) => {
          enabledCommands[name] = def;
        },
        on: (name: string, fn: any) => {
          enabledHandlers[name] = fn;
        },
      } as any,
      { enabled: true, baseUrl, project: "proj-a" },
    );
    await enabledCommands["claude-mem"].handler("off", { ui: { notify: () => {} } });
    expect(
      await enabledHandlers.before_agent_start({
        prompt: "check decision",
        systemPrompt: "BASE",
        systemPromptOptions: { littleCoder: { skillTokenBudget: 300 } },
      }),
    ).toBeUndefined();
    const offToolRes = JSON.parse(
      (await enabledTools.get("claude_mem_search").execute("t1", { query: "x" })).content[0].text,
    );
    expect(offToolRes.ok).toBe(false);
    expect(offToolRes.refused).toBe(true);

    await enabledCommands["claude-mem"].handler("on", { ui: { notify: () => {} } });
    const reEnabledTurn = await enabledHandlers.before_agent_start({
      prompt: "check decision",
      systemPrompt: "BASE",
      systemPromptOptions: { littleCoder: { skillTokenBudget: 300 } },
    });
    expect(reEnabledTurn?.message?.customType).toBe("lc-claude-mem");

    // 3. Timeline excludes cross-project structured IDs even when echoed in content text
    const tlClient = new ClaudeMemClient({ enabled: true, baseUrl, project: "proj-a" });
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          observations: [
            { id: 41, project: "proj-a", title: "Local" },
            { id: 99, project: "proj-other", title: "Cross-project" },
            { id: 100, project: null, title: "Null-project" },
          ],
          content: [{ type: "text", text: "Results: #41, #99, #100, #43" }],
        }),
      );
    };
    const tl = await tlClient.timeline({ query: "leak-check" });
    expect(tl.ok).toBe(true);
    expect(tl.data?.observationIds).toEqual([41, 43]);

    // 4. CLAUDE_MEM_PROJECT env lock in both resolveExtensionConfig and ClaudeMemClient
    expect(() => resolveExtensionConfig({}, { CLAUDE_MEM_PROJECT: "   " })).toThrow();
    expect(() =>
      resolveExtensionConfig({ project: "other" }, { CLAUDE_MEM_PROJECT: "locked-env" }),
    ).toThrow();
    expect(
      () => new ClaudeMemClient({ enabled: true, baseUrl, env: { CLAUDE_MEM_PROJECT: "   " } }),
    ).toThrow();
    expect(
      () =>
        new ClaudeMemClient({
          enabled: true,
          baseUrl,
          project: "other",
          env: { CLAUDE_MEM_PROJECT: "locked-env" },
        }),
    ).toThrow();

    // 5. saveMemory aborts on title or metadata <private> pass exhaustion
    const saveClient = new ClaudeMemClient({
      enabled: true,
      baseUrl,
      project: "proj-a",
      allowSave: true,
    });
    captured = [];
    const titleExhaust = await saveClient.saveMemory({
      text: "ok",
      title: "<private>x</private>",
      _maxPrivateOps: 3,
    });
    expect(titleExhaust.ok).toBe(false);
    expect(titleExhaust.refused).toBe(true);
    const metaExhaust = await saveClient.saveMemory({
      text: "ok",
      metadata: { k: "<private>secret</private>" },
      _maxPrivateOps: 3,
    });
    expect(metaExhaust.ok).toBe(false);
    expect(metaExhaust.refused).toBe(true);
    expect(captured).toHaveLength(0);

    // 6. Semantic query uses codepoint length (< 3 astral chars fall back to /api/search)
    captured = [];
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: 1, project: "proj-a" }]));
    };
    const twoCodepoints = await tlClient.semanticSearch({ query: "🚀a" });
    expect(twoCodepoints.ok).toBe(true);
    expect(captured[0].method).toBe("GET");
    expect(captured[0].url).toContain("/api/search?");
  });
});
