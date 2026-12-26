import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type Tool as MCPTool,
} from "@modelcontextprotocol/sdk/types.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { schemas, type Tool } from "./schema.js";
import { Session, disclosure } from "./session.js";

const descriptions: Record<Tool, string> = {
  get_market_risk_snapshot:
    "Read public L2, bid, ask, spread, rules and perpetual prices. Use BTC or ETH for venue defaults or a native symbol.",
  evaluate_pretrade_risk:
    "Check without submitting. Supply exactly one positive decimal string size (base) or notional (quote), and limitPrice only for limit orders.",
  get_risk_policy: "Inspect limits, allowlists, live mode and kill switch.",
  get_session_exposure:
    "Inspect cumulative gross exposure, tracked orders, kill switch and recent audit records.",
  submit_guarded_order:
    "Evaluate then reserve exposure and submit. Supply size or notional, and limitPrice only for limit orders. Market uses price-bounded IOC. Live requires --live and confirmLive.",
  trip_kill_switch:
    "Latch immediately until restart. Optional cancellation of session orders or all regular orders for an explicit exchange and market. Live cancellation requires --live and confirmLive.",
};

function server(session: Session) {
  const mcp = new Server(
    { name: "risk-compliance-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  const tools = (Object.keys(schemas) as Tool[]).map((name) => {
    const write =
      name === "submit_guarded_order" || name === "trip_kill_switch";
    const local = name === "get_session_exposure" || name === "get_risk_policy";
    return {
      name,
      description: descriptions[name] + (session.live ? " " + disclosure : ""),
      inputSchema: z.toJSONSchema(schemas[name], {
        io: "input",
        target: "draft-7",
      }) as MCPTool["inputSchema"],
      annotations: {
        readOnlyHint: !write,
        destructiveHint: write,
        idempotentHint: !write,
        openWorldHint: !local,
      },
    };
  });
  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const notice = session.live ? { disclosure } : {};
    try {
      if (!Object.hasOwn(schemas, params.name)) throw Error();
      const result = {
        ...(await session.call(params.name as Tool, params.arguments ?? {})),
        ...notice,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (error) {
      const message =
        error instanceof z.ZodError ? "Invalid tool arguments" : "Tool failed";
      return {
        isError: true,
        content: [
          { type: "text", text: JSON.stringify({ error: message, ...notice }) },
        ],
      };
    }
  });
  return mcp;
}

export async function start(http: boolean, port: number, live: boolean) {
  const file = process.env.RISK_COMPLIANCE_MCP_POLICY;
  const session = new Session(
    file ? JSON.parse(readFileSync(file, "utf8")) : {},
    live,
    process.env.RISK_COMPLIANCE_MCP_AUDIT_DIR,
  );
  if (live) process.stderr.write(disclosure + "\n");
  let close: () => Promise<void>;
  if (http) {
    const listener = createServer(async (req, res) => {
      if (req.url !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      const address = listener.address();
      if (
        !address ||
        typeof address === "string" ||
        !["127.0.0.1", "localhost"].some(
          (h) => req.headers.host === h + ":" + address.port,
        ) ||
        req.headers.origin
      ) {
        res.writeHead(403).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" }).end();
        return;
      }
      const mcp = server(session);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => void mcp.close());
      try {
        await mcp.connect(transport);
        await transport.handleRequest(req, res);
      } catch {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      }
    });
    listener.listen(port, "127.0.0.1");
    await once(listener, "listening");
    const addr = listener.address();
    if (!addr || typeof addr === "string") throw Error();
    process.stderr.write(`Listening on http://127.0.0.1:${addr.port}/mcp\n`);
    close = () => new Promise((resolve) => listener.close(() => resolve()));
  } else {
    const mcp = server(session);
    await mcp.connect(new StdioServerTransport());
    close = () => mcp.close();
    process.stdin.once("end", () => void shutdown());
  }
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await close();
    await session.close();
    process.exit(0);
  }
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
