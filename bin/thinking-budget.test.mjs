import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

// A queued follow-up alone doesn't mean pi delivered it. Exercise the same
// bundled CLI and print-mode await as a headless job, with a local SSE model.
it.each(["open", "buffered"])("completes the same -p run after a budget interrupt (%s stream)", async (stream) => {
  const home = mkdtempSync(join(tmpdir(), "lc-budget-"));
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ data: [], default_generation_settings: { n_ctx: 32768 } }));
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta, finish_reason = null) => {
      const data = { model: request.model, choices: [{ index: 0, delta, finish_reason }] };
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    send({ role: "assistant" });
    if (requests.length === 1) {
      // The first stream either never ends or finishes in the same burst
      // as the over-budget delta. Both need a fresh signal to continue.
      send({ reasoning_content: "still thinking" });
      if (stream === "open") return;
    } else {
      send({ content: "task complete" });
    }
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const run = promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("./little-coder.mjs", import.meta.url)),
      "--no-update-check", "--no-session", "--model", "llamacpp/qwen4-35b-a3b",
      "--thinking", "high", "-p", "--mode", "json", "Please finish the task.",
    ], {
      cwd: home,
      timeout: 30_000,
      env: {
        ...process.env, HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
        PI_OFFLINE: "1", LITTLE_CODER_BENCHMARK: "", LITTLE_CODER_THINKING_BUDGET: "1",
        LLAMACPP_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLAMACPP_API_KEY: "local",
      },
    });
    run.child.stdin.end();
    const { stdout } = await run;
    const events = stdout.trim().split("\n").map(line => JSON.parse(line));
    expect(requests.map(r => r.reasoning_effort)).toEqual(["high", "off"]);
    const users = requests[1].messages.filter(m => m.role === "user");
    expect(users.filter(m => JSON.stringify(m.content).includes("[thinking budget exceeded]"))).toHaveLength(1);
    const replies = events.filter(e => e.type === "message_end" && e.message.role === "assistant");
    expect(replies.map(e => e.message.stopReason)).toEqual(["aborted", "stop"]);
    expect(replies[1].message.content).toContainEqual(expect.objectContaining({ text: "task complete" }));
    expect(events.filter(e => e.type === "agent_settled").map(e => e.aborted)).toEqual([false]);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  }
}, 45_000);
