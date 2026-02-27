/**
 * Serena MCP Extension
 *
 * Exposes Serena MCP tools as native Pi tools via Streamable HTTP.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
} from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { connect, createServer } from "node:net";

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_SERENA_PORT = 9121;
const DEFAULT_SERENA_HOST = "localhost";
const SERENA_CONTEXT = "agent";
const SERENA_STARTUP_TIMEOUT_MS = 15_000;
const SERENA_POLL_INTERVAL_MS = 500;
const DEFAULT_SERENA_URL = `http://${DEFAULT_SERENA_HOST}:${DEFAULT_SERENA_PORT}/mcp`;

type McpContentPart = { type?: string; text?: string } & Record<string, unknown>;

export default function (pi: ExtensionAPI) {
  let clientPromise: Promise<Client> | null = null;
  let activeClient: Client | null = null;
  let projectRoot = process.cwd();
  let serverProcess: ChildProcess | null = null;
  let serverStartPromise: Promise<void> | null = null;
  let serenaPort = Number(process.env.SERENA_MCP_PORT ?? "0");
  let serenaUrl = new URL(
    `http://${DEFAULT_SERENA_HOST}:${serenaPort || DEFAULT_SERENA_PORT}/mcp`,
  );
  const defaultBlockedToolNames = ["read", "write", "edit", "ls", "find", "grep"];
  let blockedToolNames = [...defaultBlockedToolNames];

  const settingsPath = () => path.join(projectRoot, ".pi", "settings.json");

  const loadBlockedTools = async () => {
    try {
      const raw = await fs.readFile(settingsPath(), "utf8");
      const json = JSON.parse(raw) as Record<string, any>;
      const next = json?.serena?.blockedTools;
      if (Array.isArray(next) && next.every((name) => typeof name === "string")) {
        blockedToolNames = next;
        return;
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    blockedToolNames = [...defaultBlockedToolNames];
  };

  const saveBlockedTools = async (tools: string[]) => {
    const settingsFile = settingsPath();
    const dir = path.dirname(settingsFile);
    await fs.mkdir(dir, { recursive: true });

    let json: Record<string, any> = {};
    try {
      const raw = await fs.readFile(settingsFile, "utf8");
      json = JSON.parse(raw) as Record<string, any>;
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }

    json.serena = { ...(json.serena ?? {}), blockedTools: tools };
    await fs.writeFile(settingsFile, `${JSON.stringify(json, null, 2)}\n`, "utf8");
  };

  const resolveSerenaPort = async () => {
    if (serenaPort !== 0) {
      serenaUrl = new URL(`http://${DEFAULT_SERENA_HOST}:${serenaPort}/mcp`);
      return serenaPort;
    }

    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.listen(0, DEFAULT_SERENA_HOST, () => {
        const address = server.address();
        if (typeof address === "object" && address?.port) {
          serenaPort = address.port;
          serenaUrl = new URL(`http://${DEFAULT_SERENA_HOST}:${serenaPort}/mcp`);
        }
        server.close((err) => (err ? reject(err) : resolve()));
      });
      server.on("error", reject);
    });

    return serenaPort;
  };

  const isServerAvailable = async () => {
    const port = await resolveSerenaPort();
    return new Promise<boolean>((resolve) => {
      const socket = connect({ host: serenaUrl.hostname, port }, () => {
        socket.end();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
  };

  const waitForServer = async () => {
    const deadline = Date.now() + SERENA_STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await isServerAvailable()) return true;
      if (serverProcess && serverProcess.exitCode !== null) return false;
      await new Promise((resolve) => setTimeout(resolve, SERENA_POLL_INTERVAL_MS));
    }
    return false;
  };

  const ensureServerRunning = async () => {
    const port = await resolveSerenaPort();
    if (await isServerAvailable()) return;
    if (serverStartPromise) return serverStartPromise;

    serverStartPromise = (async () => {
      if (await isServerAvailable()) return;
      if (serverProcess && serverProcess.exitCode === null) {
        const ready = await waitForServer();
        if (!ready) throw new Error("Serena MCP server failed to start.");
        return;
      }

      serverProcess = spawn(
        "uvx",
        [
          "--from",
          "git+https://github.com/oraios/serena",
          "serena",
          "start-mcp-server",
          "--transport",
          "streamable-http",
          "--port",
          String(port),
          "--project",
          projectRoot,
          "--context",
          SERENA_CONTEXT,
        ],
        {
          cwd: projectRoot,
          env: { ...process.env },
          stdio: "ignore",
        },
      );

      serverProcess.on("exit", () => {
        serverProcess = null;
      });
      serverProcess.on("error", () => {
        serverProcess = null;
      });

      const ready = await waitForServer();
      if (!ready) throw new Error("Serena MCP server failed to start.");
    })();

    try {
      await serverStartPromise;
    } finally {
      serverStartPromise = null;
    }
  };

  const stopServer = async () => {
    if (!serverProcess) return;
    try {
      serverProcess.kill("SIGTERM");
    } catch {
      // ignore shutdown errors
    }
    serverProcess = null;
  };

  const getClient = async () => {
    if (clientPromise) return clientPromise;

    clientPromise = (async () => {
      await ensureServerRunning();

      const transport = new StreamableHTTPClientTransport(serenaUrl, { headers: {} });
      const client = new Client(
        { name: "pi-serena", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );

      await client.connect(transport);
      activeClient = client;
      return client;
    })();

    return clientPromise;
  };

  const resetClient = async () => {
    if (!activeClient) return;
    try {
      await activeClient.close();
    } catch {
      // ignore cleanup errors
    }
    activeClient = null;
    clientPromise = null;
  };

  const setProjectRoot = async (root: string) => {
    const nextRoot = root || process.cwd();
    if (nextRoot === projectRoot) return;
    projectRoot = nextRoot;
    await resetClient();
    await stopServer();
  };

  const callSerena = async (toolName: string, args: Record<string, unknown>, timeoutMs: number) => {
    const client = await getClient();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        resetClient();
        reject(new Error(`Serena MCP request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      client
        .callTool({ name: toolName, arguments: args })
        .then((response) => {
          clearTimeout(timer);
          resolve(formatContent(response.content));
        })
        .catch((error) => {
          clearTimeout(timer);
          reject(error);
        });
    });
  };

  const wrapResult = (text: string) => {
    const truncation = truncateHead(text, {
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    });

    let output = truncation.content;
    if (truncation.truncated) {
      output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines `;
      output += `(${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).]`;
    }

    return { content: [{ type: "text", text: output }] };
  };

  const withCommonHandling = async (
    signal: AbortSignal | undefined,
    timeoutSeconds: number | undefined,
    toolName: string,
    args: Record<string, unknown>,
  ) => {
    if (signal?.aborted) {
      return { content: [{ type: "text", text: "Request cancelled." }], isError: true };
    }

    const timeoutMs = timeoutSeconds ? timeoutSeconds * 1000 : DEFAULT_TIMEOUT_MS;

    try {
      const text = await callSerena(toolName, args, timeoutMs);
      return wrapResult(text);
    } catch (err: any) {
      await resetClient();
      const message = err?.message ? `Serena MCP error: ${err.message}` : "Serena MCP error.";
      return { content: [{ type: "text", text: message }], isError: true };
    }
  };

  registerSerenaTools({
    pi,
    withCommonHandling,
    getClient,
    resetClient,
    wrapResult,
    defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  });

  pi.on("tool_call", async (event) => {
    if (blockedToolNames.includes(event.toolName)) {
      return {
        block: true,
        reason: `Tool '${event.toolName}' is disabled. Use Serena tools instead.`,
      };
    }
  });

  pi.registerCommand("serena-tool-blocker", {
    description: "Configure the Serena tool blacklist",
    handler: async (_args, ctx) => {
      await setProjectRoot(ctx.cwd ?? process.cwd());
      await loadBlockedTools();

      const allTools = pi
        .getAllTools()
        .map((tool) => tool.name)
        .sort((a, b) => a.localeCompare(b));
      const blocked = new Set(blockedToolNames);

      while (ctx.hasUI) {
        const options = allTools.map(
          (name) => `${blocked.has(name) ? "✓" : " "} ${name}`,
        );
        options.push("Done");

        const choice = await ctx.ui.select("Toggle blocked tools", options);
        if (!choice || choice === "Done") break;
        const name = choice.slice(2);
        if (blocked.has(name)) {
          blocked.delete(name);
        } else {
          blocked.add(name);
        }
      }

      blockedToolNames = Array.from(blocked).sort((a, b) => a.localeCompare(b));
      await saveBlockedTools(blockedToolNames);
      if (ctx.hasUI) {
        ctx.ui.notify("Serena tool blacklist updated.", "info");
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    await setProjectRoot(ctx.cwd ?? process.cwd());
    await loadBlockedTools();
    try {
      await ensureServerRunning();
      const client = await getClient();
      const tools = await client.listTools();
      const toolNames = new Set(tools.tools.map((tool) => tool.name));

      if (toolNames.has("activate_project")) {
        await callSerena("activate_project", { project: projectRoot }, DEFAULT_TIMEOUT_MS);
      }

      if (toolNames.has("check_onboarding_performed")) {
        await callSerena("check_onboarding_performed", {}, DEFAULT_TIMEOUT_MS);
      }
    } catch {
      await resetClient();
    }
  });

  pi.on("session_shutdown", async () => {
    await resetClient();
    await stopServer();
  });
}

function formatContent(content: Array<McpContentPart> | undefined) {
  if (!content || content.length === 0) return "(empty)";
  const parts = content.map((item) => {
    if (item.type === "text") return item.text ?? "";
    return JSON.stringify(item);
  });
  const result = parts.join("\n").trim();
  return result.length ? result : "(empty)";
}
