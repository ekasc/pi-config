/**
 * Fusion Proxy — OpenAI-compatible routing proxy for Pi.
 *
 * Exposes POST /v1/chat/completions and routes each request to
 * GPT 5.5, MiniMax M3, or DeepSeek V4 Flash based on content analysis.
 *
 * Usage:
 *   npx tsx proxy/server.ts
 *
 * Then configure Pi:
 *   In ~/.pi/agent/models.json, add:
 *   {
 *     "providers": {
 *       "fusion": {
 *         "baseUrl": "http://localhost:8787/v1",
 *         "apiKey": "fusion-local",
 *         "models": [
 *           { "id": "auto", "name": "Fusion Auto", "reasoning": false, "input": ["text"], "cost": {"input":0,"output":0,"cacheRead":0,"cacheWrite":0}, "contextWindow": 200000, "maxTokens": 16384 }
 *         ]
 *       }
 *     }
 *   }
 */

import http from "node:http";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Configuration ───

const PORT = parseInt(process.env.FUSION_PORT ?? "8787", 10);
const HOST = process.env.FUSION_HOST?.trim() || "127.0.0.1";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

interface UpstreamModel {
  id: string;
  provider: string;
  baseUrl: string;
  apiKey: string;
  apiType: "openai" | "anthropic" | "minimax";
  model: string;
  thinking: string;
}

const UPSTREAMS: Record<string, UpstreamModel> = {
  gpt: {
    id: "gpt",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    apiType: "openai",
    model: "gpt-5.5",
    thinking: "xhigh",
  },
  m3: {
    id: "m3",
    provider: "minimax",
    baseUrl: "https://api.minimax.chat/v1",
    apiKey: process.env.MINIMAX_API_KEY ?? "",
    apiType: "openai",
    model: "minimax-m3",
    thinking: "medium",
  },
  deepseek: {
    id: "deepseek",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: process.env.DEEPSEEK_API_KEY ?? "",
    apiType: "openai",
    model: "deepseek-v4-flash",
    thinking: "low",
  },
};

const ROUTES = [
  {
    name: "failure-escalation",
    priority: 120,
    alias: "gpt",
    match: { failureCountAtLeast: 2 },
  },
  {
    name: "security-risk",
    priority: 100,
    alias: "gpt",
    match: {
      keywordsAny: [
        "auth", "oauth", "session", "jwt", "cookie", "csrf", "xss",
        "rbac", "permission", "secret", "token", "encryption",
        "payment", "billing", "webhook", "sql injection",
      ],
    },
  },
  {
    name: "architecture-risk",
    priority: 95,
    alias: "gpt",
    match: {
      keywordsAny: [
        "architecture", "schema", "migration", "data loss",
        "race condition", "concurrency", "transaction",
        "distributed", "cache invalidation", "refactor",
      ],
    },
  },
  {
    name: "frontend-work",
    priority: 80,
    alias: "m3",
    match: {
      keywordsAny: [
        "frontend", "react", "component", "css", "tailwind",
        "layout", "responsive", "accessibility", "form",
        "loading state", "error state", "ui", "ux",
      ],
    },
  },
  {
    name: "cheap-routine-work",
    priority: 50,
    alias: "deepseek",
    match: {
      keywordsAny: [
        "grep", "find", "inspect", "read", "lint",
        "type error", "test output", "small bug", "boilerplate",
      ],
    },
  },
];

const FALLBACKS: Record<string, string[]> = {
  gpt: ["m3", "deepseek"],
  m3: ["deepseek", "gpt"],
  deepseek: ["m3", "gpt"],
};

const DEFAULT_ALIAS = "deepseek";

// ─── Route Tracking ───

let failureCount = 0;

interface RouteLogEntry {
  at: string;
  requestId: string;
  routeAlias: string;
  routeRule: string;
  routeReason: string;
  upstreamModel: string;
  upstreamProvider: string;
  fallback: boolean;
  requestMessages: number;
  requestTools: number;
}

const routeLogs: RouteLogEntry[] = [];

function extractTextFromMessages(messages: unknown[]): string {
  const parts: string[] = [];
  for (const msg of messages as Array<{ role?: string; content?: unknown }>) {
    if (typeof msg.content === "string") {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object" && "text" in part) {
          parts.push((part as { text: string }).text);
        }
      }
    }
  }
  return parts.join(" ").toLowerCase();
}

function extractTextFromTools(tools: unknown[]): string {
  const parts: string[] = [];
  for (const tool of tools as Array<{ function?: { name?: string; description?: string } }>) {
    if (tool?.function?.name) parts.push(tool.function.name);
    if (tool?.function?.description) parts.push(tool.function.description);
  }
  return parts.join(" ").toLowerCase();
}

function selectRoute(
  messagesText: string,
  toolsText: string
): { alias: string; rule: string; reason: string } {
  const corpus = `${messagesText} ${toolsText}`;
  const sorted = [...ROUTES].sort((a, b) => b.priority - a.priority);

  for (const route of sorted) {
    const { match } = route;

    if (match.failureCountAtLeast !== undefined && failureCount >= match.failureCountAtLeast) {
      return { alias: route.alias, rule: route.name, reason: `failure count ${failureCount}` };
    }

    if (match.keywordsAny) {
      const matched = match.keywordsAny.find((kw) => corpus.includes(kw));
      if (matched) {
        return { alias: route.alias, rule: route.name, reason: `keyword "${matched}"` };
      }
    }
  }

  return { alias: DEFAULT_ALIAS, rule: "default", reason: "no rule matched" };
}

function resolveUpstream(alias: string): UpstreamModel | null {
  return UPSTREAMS[alias] ?? null;
}

async function tryUpstream(
  alias: string,
  body: Record<string, unknown>
): Promise<{ response: Response; upstream: UpstreamModel } | null> {
  const upstream = resolveUpstream(alias);
  if (!upstream || !upstream.apiKey) return null;

  const url = `${upstream.baseUrl}/chat/completions`;

  // Build the upstream request body
  const upstreamBody: Record<string, unknown> = {
    ...body,
    model: upstream.model,
  };

  // Remove fusion-specific fields
  delete upstreamBody.fusion_route;

  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${upstream.apiKey}`,
      },
      body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(120000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "unknown error");
      console.error(`[fusion] upstream ${alias} returned ${resp.status}: ${errText.slice(0, 200)}`);
      return null;
    }

    return { response: resp, upstream };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[fusion] upstream ${alias} failed: ${msg}`);
    return null;
  }
}

// ─── Request Handler ───

function generateRequestId(): string {
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function handleChatCompletions(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  // Read body
  const chunks: Buffer[] = [];
  let bodyBytes = 0;
  for await (const value of req) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    bodyBytes += chunk.length;
    if (bodyBytes > MAX_BODY_BYTES) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Request body too large" }));
      return;
    }
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks).toString();

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid JSON body" }));
    return;
  }

  const requestId = generateRequestId();
  const messages = (body.messages ?? []) as unknown[];
  const tools = (body.tools ?? []) as unknown[];
  const stream = body.stream === true;

  const messagesText = extractTextFromMessages(messages);
  const toolsText = extractTextFromTools(tools);

  // Select route
  const route = selectRoute(messagesText, toolsText);

  // Log entry
  const logEntry: RouteLogEntry = {
    at: new Date().toISOString(),
    requestId,
    routeAlias: route.alias,
    routeRule: route.rule,
    routeReason: route.reason,
    upstreamModel: "",
    upstreamProvider: "",
    fallback: false,
    requestMessages: messages.length,
    requestTools: tools.length,
  };

  console.log(
    `[fusion] ${requestId}: route=${route.alias} rule=${route.rule} reason="${route.reason}"`
  );

  // Try primary, then fallbacks
  const aliasesToTry = [route.alias, ...(FALLBACKS[route.alias] ?? [])];

  let result: { response: Response; upstream: UpstreamModel } | null = null;
  for (const alias of aliasesToTry) {
    result = await tryUpstream(alias, body);
    if (result) {
      logEntry.upstreamModel = result.upstream.model;
      logEntry.upstreamProvider = result.upstream.provider;
      logEntry.fallback = alias !== route.alias;
      break;
    }
  }

  if (!result) {
    failureCount++;
    logEntry.upstreamModel = "none";
    logEntry.upstreamProvider = "none";

    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message: "All upstream providers failed",
          type: "upstream_error",
          code: "all_failed",
        },
      })
    );

    routeLogs.push(logEntry);
    await logToFile(logEntry);
    return;
  }

  const { response: upstreamResp, upstream } = result;
  failureCount = 0;

  // Stream or buffer the response
  if (stream) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Fusion-Route": route.alias,
      "X-Fusion-Rule": route.rule,
      "X-Fusion-Request-Id": requestId,
    });

    // Pipe the upstream SSE stream
    if (!upstreamResp.body) {
      res.end();
      return;
    }

    const reader = upstreamResp.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } catch (err: unknown) {
      // Stream interrupted
      console.error(`[fusion] stream error: ${err}`);
    }

    res.end();
  } else {
    // Non-streaming: buffer and rewrite
    const respBody = await upstreamResp.text();

    res.writeHead(200, {
      "Content-Type": "application/json",
      "X-Fusion-Route": route.alias,
      "X-Fusion-Rule": route.rule,
      "X-Fusion-Request-Id": requestId,
    });

    // Rewrite model field
    const rewritten = rewriteJsonModel(respBody, upstream.model);
    res.end(rewritten);
  }

  routeLogs.push(logEntry);
  await logToFile(logEntry);
}

function rewriteJsonModel(body: string, actualModel: string): string {
  try {
    const data = JSON.parse(body);
    data.model = actualModel;
    return JSON.stringify(data);
  } catch {
    return body;
  }
}

// ─── Logging ───

const LOG_DIR = join(__dirname, "..", "state", "experimental-fusion-proxy");

async function logToFile(entry: RouteLogEntry): Promise<void> {
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(
      join(LOG_DIR, "proxy-calls.jsonl"),
      JSON.stringify(entry) + "\n",
      "utf-8"
    );
  } catch {
    // fail soft
  }
}

// ─── Server ───

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  // Health check
  if (url.pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        uptime: process.uptime(),
        routeLogs: routeLogs.length,
        failureCount,
      })
    );
    return;
  }

  // Route debug
  if (url.pathname === "/routes/debug" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        routes: ROUTES.map((r) => ({
          name: r.name,
          priority: r.priority,
          alias: r.alias,
          match: r.match,
        })),
        upstreams: Object.fromEntries(
          Object.entries(UPSTREAMS).map(([k, v]) => [
            k,
            { provider: v.provider, model: v.model, hasKey: !!v.apiKey },
          ])
        ),
        defaults: { alias: DEFAULT_ALIAS },
        fallbacks: FALLBACKS,
        recentLogs: routeLogs.slice(-20),
        failureCount,
      })
    );
    return;
  }

  // Chat completions
  if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
    try {
      await handleChatCompletions(req, res);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[fusion] handler error: ${msg}`);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: msg } }));
      }
    }
    return;
  }

  // 404
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, HOST, () => {
  console.log(`[fusion] proxy listening on http://${HOST}:${PORT}`);
  console.log(`[fusion] POST /v1/chat/completions — route requests`);
  console.log(`[fusion] GET  /health — health check`);
  console.log(`[fusion] GET  /routes/debug — route config and recent logs`);
  console.log();
  console.log("[fusion] upstreams:");
  for (const [alias, upstream] of Object.entries(UPSTREAMS)) {
    console.log(`  ${alias}: ${upstream.provider}/${upstream.model} (key: ${upstream.apiKey ? "set" : "MISSING"})`);
  }
  console.log();
  console.log("[fusion] routes:");
  for (const route of ROUTES.sort((a, b) => b.priority - a.priority)) {
    console.log(`  [${route.priority}] ${route.name} -> ${route.alias}`);
  }
  console.log();
  console.log(`[fusion] default: ${DEFAULT_ALIAS}`);
});
