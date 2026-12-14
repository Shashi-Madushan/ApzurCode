import { reportProblem } from "../core/problems.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { McpServerConfig } from "../core/types.ts";
import { scrubbedEnv } from "../tools/shell-env.ts";
import type { ToolDefinition } from "../tools/types.ts";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

const REQUEST_TIMEOUT_MS = 60_000;

export class McpClient {
  readonly serverName: string;
  private config: McpServerConfig;
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private exited = false;

  constructor(serverName: string, config: McpServerConfig) {
    this.serverName = serverName;
    this.config = config;
  }

  private send(message: Record<string, unknown>): void {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error(`MCP server ${this.serverName} is not running; restart the app to use it again`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.serverName}: ${method} timed out`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.send({ id, method, params });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
        if (typeof msg.id !== "number") continue;
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "MCP error"));
        else p.resolve(msg.result);
      } catch (err) {
        reportProblem("mcp", "An MCP server sent a message that could not be parsed", err);
      }
    }
  }

  async start(cwd: string): Promise<ToolDefinition[]> {
    this.child = spawn(this.config.command, this.config.args ?? [], {
      cwd,
      env: scrubbedEnv(this.config.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (c: Buffer) => this.onData(c));
    this.child.stderr.on("data", () => undefined);
    // Writing to a server that just died must not crash the app; "close" reports it.
    this.child.stdin.on("error", () => undefined);
    this.child.on("close", () => {
      this.exited = true;
      for (const p of this.pending.values()) p.reject(new Error(`MCP ${this.serverName} exited`));
      this.pending.clear();
    });
    const spawnError = new Promise<never>((_, reject) => this.child!.on("error", reject));

    await Promise.race([
      this.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "apzur", version: "0.2.0" },
      }),
      spawnError,
    ]);
    this.send({ method: "notifications/initialized" });

    const listed = (await this.request("tools/list")) as { tools?: McpToolInfo[] };
    return (listed.tools ?? []).map((t) => this.toToolDefinition(t));
  }

  private toToolDefinition(info: McpToolInfo): ToolDefinition {
    return {
      name: `mcp__${this.serverName}__${info.name}`,
      description: `[MCP ${this.serverName}] ${info.description ?? info.name}`,
      // Read-only MCP tools should not prompt in accept-edits and may run in parallel.
      mutating: info.annotations?.readOnlyHint !== true,
      parameters: info.inputSchema ?? { type: "object", properties: {} },
      execute: async (args) => {
        try {
          const res = (await this.request("tools/call", { name: info.name, arguments: args })) as {
            content?: Array<{ type: string; text?: string }>;
            isError?: boolean;
          };
          const text = (res.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
          return { ok: !res.isError, output: text || "(empty result)" };
        } catch (err) {
          return { ok: false, output: `MCP call failed: ${(err as Error).message}` };
        }
      },
    };
  }

  stop(): void {
    this.child?.kill("SIGTERM");
  }
}

export async function connectMcpServers(
  servers: Record<string, McpServerConfig>,
  cwd: string
): Promise<{ tools: ToolDefinition[]; clients: McpClient[]; errors: string[] }> {
  const tools: ToolDefinition[] = [];
  const clients: McpClient[] = [];
  const errors: string[] = [];
  await Promise.all(
    Object.entries(servers).map(async ([name, cfg]) => {
      const client = new McpClient(name, cfg);
      try {
        tools.push(...(await client.start(cwd)));
        clients.push(client);
      } catch (err) {
        client.stop();
        errors.push(`${name}: ${(err as Error).message}`);
      }
    })
  );
  return { tools, clients, errors };
}
