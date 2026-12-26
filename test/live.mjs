import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { connect } from "./client.mjs";
if (process.env.RISK_COMPLIANCE_MCP_LIVE_DATA !== "1") {
  console.error(
    "Set RISK_COMPLIANCE_MCP_LIVE_DATA=1 to enable keyless exchange requests.",
  );
  process.exit(2);
}
execFileSync("npm", ["run", "build"], { stdio: "inherit" });
const { exchanges } = await import("../dist/index.js");
for (const mode of ["stdio", "http"]) {
  const { call, stop } = await connect(mode);
  try {
    for (const exchange of exchanges) {
      const market = exchange === "hyperliquid" ? "perp" : "spot";
      const order = {
        exchange,
        market,
        symbol: "BTC",
        orderType: "market",
        notional: "25",
        side: "buy",
      };
      try {
        const read = await call("get_market_risk_snapshot", {
          exchanges: [exchange],
          market,
          symbol: order.symbol,
        });
        const evaluation = await call("evaluate_pretrade_risk", order);
        const submit = await call("submit_guarded_order", order);
        const snapshot = read.structuredContent.snapshots[0];
        assert.ok(
          snapshot.bid &&
            snapshot.ask &&
            snapshot.rules.tickSize &&
            snapshot.asks.length,
        );
        for (const result of [evaluation, submit]) {
          assert.equal(typeof result.structuredContent.approved, "boolean");
          assert.ok(
            !result.structuredContent.reasons.some(
              (r) => r.code === "DATA_UNAVAILABLE",
            ),
          );
        }
        assert.equal(submit.structuredContent.dryRun, true);
        assert.equal(submit.structuredContent.submitted, false);
        console.log(mode, exchange, market, "keyless checks passed");
      } catch {
        console.error(mode, exchange, market, "keyless checks failed");
        process.exitCode = 1;
      }
    }
  } finally {
    await stop();
  }
}
