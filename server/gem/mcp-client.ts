// Minimal lazy JSON-RPC 2.0 MCP client (stdio + HTTP) for Antigravitly's Gemini harness (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import type { NormalizedToolDef } from "./tool-bridge";

export interface GeminiMcpServerEntry {
  name: string;
  config: ProviderMcpServerConfig;
  description?: string;
}

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

class StdioMcpConnection {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = "";
  private initialized = false;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly cfg: Extract<ProviderMcpServerConfig, { type: "stdio" }>) {}

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
      env: { ...process.env, ...(this.cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.initialized = false;
    const failAll = (reason: string) => {
      for (const [id, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
        this.pending.delete(id);
      }
    };
    // Prevent EPIPE on closed stdin or an undrained stderr pipe from crashing or deadlocking the plugin.
    child.stdin.on("error", (err) => failAll(err.message));
    child.stdout.on("error", (err) => failAll(err.message));
    child.stderr.on("error", () => {});
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === "number") {
            const waiter = this.pending.get(msg.id);
            if (waiter) {
              this.pending.delete(msg.id);
              clearTimeout(waiter.timer);
              if (msg.error) {
                waiter.reject(new Error(msg.error.message || `MCP error ${msg.error.code ?? ""}`));
              } else {
                waiter.resolve(msg.result);
              }
            }
          }
        } catch {
          // Ignore non-JSON stdout banner lines from MCP servers.
        }
      }
    });
    child.on("error", (err) => failAll(err.message));
    child.on("close", (code) => {
      failAll(`MCP server exited (code ${code ?? "null"})`);
      if (this.child === child) this.child = null;
    });
    return child;
  }

  private rpc(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    const child = this.ensureProcess();
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(line, "utf8", (err) => {
          if (!err) return;
          const waiter = this.pending.get(id);
          if (waiter) {
            this.pending.delete(id);
            clearTimeout(waiter.timer);
            waiter.reject(err);
          }
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "antigravitly-gemini", version: "1.0.0" },
    });
    try {
      this.child?.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
        "utf8",
      );
    } catch {
      // Best-effort notification.
    }
    this.initialized = true;
  }

  async listTools(): Promise<unknown> {
    await this.initialize();
    return this.rpc("tools/list", {});
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize();
    return this.rpc("tools/call", { name, arguments: args }, 45_000);
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("MCP connection closed"));
      this.pending.delete(id);
    }
    if (child && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
    }
  }
}

async function httpMcpRpc(
  cfg: Extract<ProviderMcpServerConfig, { type: "http" | "sse" }>,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(cfg.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    ...(signal ? { signal: signal as never } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);

  // Handle Streamable HTTP (JSON or SSE data: lines).
  const trimmed = text.trim();
  let parsed: JsonRpcResponse | null = null;
  if (trimmed.startsWith("{")) {
    parsed = JSON.parse(trimmed) as JsonRpcResponse;
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const body = line.slice(5).trim();
      if (!body || body === "[DONE]") continue;
      try {
        const obj = JSON.parse(body) as JsonRpcResponse;
        if ("result" in obj || "error" in obj) parsed = obj;
      } catch {
        // Keep scanning SSE lines.
      }
    }
  }
  if (!parsed) throw new Error("MCP HTTP server returned an unreadable JSON-RPC response.");
  if (parsed.error) throw new Error(parsed.error.message || "MCP HTTP RPC error");
  return parsed.result;
}

export const MCP_BRIDGE_TOOL_DEFINITIONS: readonly NormalizedToolDef[] = [
  {
    name: "mcp_list_tools",
    description: "List available tools and their JSON schemas on a connected MCP server.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Exact name of the connected MCP server" },
      },
      required: ["server"],
    },
  },
  {
    name: "mcp_call_tool",
    description: "Invoke a tool on a connected MCP server. Call mcp_list_tools first if you do not know its exact parameter schema.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Exact name of the connected MCP server" },
        tool: { type: "string", description: "Exact tool name on that MCP server" },
        arguments: { type: "object", description: "Arguments object for the tool" },
      },
      required: ["server", "tool"],
    },
  },
];

export async function loadSessionMcpServers(
  configMcpServers: Readonly<Record<string, ProviderMcpServerConfig>> | undefined,
  envConfigPath?: string,
): Promise<Map<string, GeminiMcpServerEntry>> {
  const map = new Map<string, GeminiMcpServerEntry>();

  if (envConfigPath?.trim()) {
    try {
      const raw = await readFile(envConfigPath.trim(), "utf8");
      const parsed = JSON.parse(raw) as {
        mcpServers?: Record<string, ProviderMcpServerConfig & { description?: string }>;
      };
      if (parsed?.mcpServers && typeof parsed.mcpServers === "object") {
        for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
          if (!cfg || typeof cfg !== "object") continue;
          map.set(name, { name, config: cfg, description: cfg.description });
        }
      }
    } catch {
      // Ignore unreadable optional MCPsly session file.
    }
  }

  if (configMcpServers) {
    for (const [name, cfg] of Object.entries(configMcpServers)) {
      if (!map.has(name)) {
        map.set(name, { name, config: cfg });
      }
    }
  }

  return map;
}

export class GeminiMcpHub {
  private readonly stdioConns = new Map<string, StdioMcpConnection>();

  constructor(private readonly servers: Map<string, GeminiMcpServerEntry>) {}

  listServerNames(): GeminiMcpServerEntry[] {
    return [...this.servers.values()];
  }

  private getStdio(entry: GeminiMcpServerEntry): StdioMcpConnection {
    let conn = this.stdioConns.get(entry.name);
    if (!conn) {
      conn = new StdioMcpConnection(entry.config as Extract<ProviderMcpServerConfig, { type: "stdio" }>);
      this.stdioConns.set(entry.name, conn);
    }
    return conn;
  }

  async listTools(serverName: string, signal?: AbortSignal): Promise<{ ok: boolean; output: string }> {
    const entry = this.servers.get(serverName);
    if (!entry) {
      return {
        ok: false,
        output: `Unknown MCP server "${serverName}". Available: ${[...this.servers.keys()].join(", ") || "(none)"}`,
      };
    }
    try {
      const result =
        entry.config.type === "stdio"
          ? await this.getStdio(entry).listTools()
          : await httpMcpRpc(entry.config, "tools/list", {}, signal);
      const tools = Array.isArray((result as { tools?: unknown[] })?.tools)
        ? ((result as { tools: Array<Record<string, unknown>> }).tools)
        : [];
      const compact = tools.map((t) => ({
        name: t.name,
        ...(typeof t.description === "string" ? { description: t.description.slice(0, 180) } : {}),
        inputSchema: t.inputSchema,
      }));
      return {
        ok: true,
        output: JSON.stringify(compact, null, 2).slice(0, 22_000),
      };
    } catch (err) {
      return {
        ok: false,
        output: `MCP list_tools failed on "${serverName}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; output: string }> {
    const entry = this.servers.get(serverName);
    if (!entry) {
      return {
        ok: false,
        output: `Unknown MCP server "${serverName}". Available: ${[...this.servers.keys()].join(", ") || "(none)"}`,
      };
    }
    try {
      const result =
        entry.config.type === "stdio"
          ? await this.getStdio(entry).callTool(toolName, args)
          : await httpMcpRpc(entry.config, "tools/call", { name: toolName, arguments: args }, signal);
      const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
      const isErr = Boolean((result as { isError?: boolean })?.isError);
      return { ok: !isErr, output: text.slice(0, 22_000) };
    } catch (err) {
      return {
        ok: false,
        output: `MCP call_tool "${serverName}.${toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  close(): void {
    for (const conn of this.stdioConns.values()) conn.close();
    this.stdioConns.clear();
  }
}
