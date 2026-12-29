export type McpGatherRequest = {
  request: string;
  missing_inputs: string[];
  consumer_inputs: Record<string, unknown>;
};

export type McpGatherResponse = {
  filled_inputs?: Record<string, unknown>;
  notes?: string;
};

function httpBase(): string | null {
  const url = (process.env.MAESTRO_MCP_CONTEXT_URL ?? "").trim();
  return url.length ? url : null;
}

function stdioConfig():
  | {
      command: string;
      args: string[];
      cwd?: string;
      toolName: string;
    }
  | null {
  const argsRaw = (process.env.MAESTRO_MCP_CONTEXT_ARGS ?? "").trim();
  if (!argsRaw) return null;

  let args: string[] | null = null;
  try {
    const parsed = JSON.parse(argsRaw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
      args = parsed;
    }
  } catch {
    // ignore; try fallback parsing below
  }

  if (!args) {
    // Fallback: whitespace split (useful for simple `node path/to/server.js`-style args)
    args = argsRaw.split(/\s+/g).filter(Boolean);
  }

  const command = (process.env.MAESTRO_MCP_CONTEXT_COMMAND ?? "node").trim() || "node";
  const cwd = (process.env.MAESTRO_MCP_CONTEXT_CWD ?? "").trim() || undefined;
  const toolName = (process.env.MAESTRO_MCP_CONTEXT_TOOL ?? "gather_missing_inputs").trim();
  if (!toolName) return null;

  return { command, args, cwd, toolName };
}

async function gatherViaStdioMcp(
  payload: McpGatherRequest,
  timeoutMs: number
): Promise<McpGatherResponse | null> {
  const cfg = stdioConfig();
  if (!cfg) return null;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), Math.max(250, timeoutMs));

  try {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");

    const client = new Client({ name: "maestro-orchestrator", version: "0.1.0" });
    const transport = new StdioClientTransport({
      command: cfg.command,
      args: cfg.args,
      cwd: cfg.cwd,
      env: process.env as Record<string, string>,
      stderr: "inherit",
    });

    await client.connect(transport, { timeout: timeoutMs, signal: controller.signal });

    const result = (await client.request(
      {
        method: "tools/call",
        params: { name: cfg.toolName, arguments: payload },
      },
      CallToolResultSchema,
      { timeout: timeoutMs, signal: controller.signal }
    )) as any;

    await client.close().catch(() => undefined);

    const structured = result?.structuredContent;
    if (structured && typeof structured === "object") return structured as McpGatherResponse;

    const text = result?.content?.find?.((c: any) => c?.type === "text")?.text;
    if (typeof text === "string") {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") return parsed as McpGatherResponse;
      } catch {
        // ignore
      }
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function gatherMissingInputsFromMcp(
  payload: McpGatherRequest
): Promise<McpGatherResponse | null> {
  const timeoutMs = Number.parseInt(process.env.MAESTRO_MCP_TIMEOUT_MS ?? "2500", 10);

  // Prefer stdio MCP (real MCP client) when configured.
  const viaStdio = await gatherViaStdioMcp(payload, timeoutMs);
  if (viaStdio) return viaStdio;

  // Fallback to legacy HTTP context service.
  const url = httpBase();
  if (!url) return null;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), Math.max(250, timeoutMs));

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as McpGatherResponse;
    if (!data || typeof data !== "object") return null;
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

