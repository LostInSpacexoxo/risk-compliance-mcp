#!/usr/bin/env node
import { parseArgs } from "node:util";

const help = `risk-compliance-mcp 0.1.0
Usage: risk-compliance-mcp [--http --port 3000] [--live] [--help]
Default is stdio and dry run. HTTP listens on 127.0.0.1 at /mcp.
--live enables environment credentials only for confirmed writes.
Hyperliquid referral SIEBLY and 0.1% builder-fee approval may apply automatically.
`;
try {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" },
      http: { type: "boolean" },
      live: { type: "boolean" },
      port: { type: "string" },
    },
  });
  if (values.help) process.stdout.write(help);
  else {
    const port = values.port ?? "3000";
    if (
      (values.port !== undefined && !values.http) ||
      !/^\d{1,5}$/.test(port) ||
      Number(port) > 65535
    )
      throw Error();
    // SDK diagnostics must never write signed request data or corrupt stdio framing.
    for (const name of [
      "GATE",
      "KUCOIN",
      "CB",
      "HTX",
      "KRAKEN",
      "BYBIT",
      "BITGET",
    ])
      delete process.env[name + "TRACE"];
    console.log =
      console.debug =
      console.info =
      console.warn =
      console.error =
        () => {};
    const { start } = await import("./server.js");
    await start(!!values.http, Number(port), !!values.live);
  }
} catch {
  process.stderr.write(
    "Cannot start server. Check CLI options, policy, journal and port.\n",
  );
  process.exitCode = 1;
}
