import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";

export async function connect(mode, fixturePort, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "risk-mcp-"));
  const args = [
    ...(fixturePort ? ["--import", "./test/loopback.mjs"] : []),
    "dist/cli.js",
    ...(extra.live ? ["--live"] : []),
  ];
  const env = {
    PATH: process.env.PATH,
    RISK_COMPLIANCE_MCP_AUDIT_DIR: dir,
    ...(fixturePort ? { FIXTURE_PORT: fixturePort } : {}),
    ...extra.env,
  };
  const client = new Client({ name: "risk-tests", version: "1" });
  let child,
    url,
    transport,
    stderr = "";
  try {
    if (mode === "stdio") {
      transport = new StdioClientTransport({
        command: process.execPath,
        args,
        env,
        stderr: "pipe",
      });
      transport.stderr.on("data", (data) => (stderr += data));
      await client.connect(transport);
      child = transport._process;
    } else {
      child = spawn(process.execPath, [...args, "--http", "--port", "0"], {
        env,
      });
      child.stderr.on("data", (data) => (stderr += data));
      url = await new Promise((resolve, reject) => {
        child.stderr.on("data", () => {
          const match = stderr.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
          if (match) resolve(new URL(match[0]));
        });
        child.once("exit", () => reject(Error("HTTP startup failed")));
      });
      transport = new StreamableHTTPClientTransport(url);
      await client.connect(transport);
    }
    assert.equal(client.getServerVersion().version, "0.1.0");
    return {
      url,
      dir,
      client,
      call: (name, args = {}) => client.callTool({ name, arguments: args }),
      async stop() {
        try {
          const exited = once(child, "exit");
          child.kill(mode === "stdio" ? "SIGINT" : "SIGTERM");
          assert.deepEqual(await exited, [0, null]);
          await client.close();
          return stderr;
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    };
  } catch (e) {
    child?.kill();
    await client.close();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
