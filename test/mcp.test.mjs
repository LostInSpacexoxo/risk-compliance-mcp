import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { connect } from "./client.mjs";
import { fixture, binanceFixture, credentials } from "./fixture.mjs";

const order = {
  exchange: "binance",
  market: "spot",
  symbol: "BTC",
  side: "buy",
  orderType: "limit",
  size: "0.1014",
  limitPrice: "99.999",
};
const names = [
  "get_market_risk_snapshot",
  "evaluate_pretrade_risk",
  "get_risk_policy",
  "get_session_exposure",
  "submit_guarded_order",
  "trip_kill_switch",
];
for (const mode of ["stdio", "http"])
  for (const live of [false, true]) {
    test(
      mode + (live ? " confirmed live loopback" : " default dry run"),
      { timeout: 20000 },
      async (t) => {
        const writes = [];
        const server = await fixture((req) => {
          if (req.path.endsWith("/order")) writes.push(req.method);
          return binanceFixture(req);
        });
        t.after(server.close);
        const env = credentials("binance");
        const { call, client, url, dir, stop } = await connect(
          mode,
          server.port,
          { live, env },
        );
        t.after(async () => {
          const logs = await stop();
          if (live) assert.match(logs, /SIEBLY.*0\.1%/);
          for (const value of Object.values(env))
            assert.ok(!logs.includes(value));
        });
        if (url) {
          assert.equal((await fetch(new URL("/", url))).status, 404);
          assert.equal(
            (
              await fetch(url, {
                method: "POST",
                headers: { Origin: "https://example.invalid" },
              })
            ).status,
            403,
          );
          assert.equal(
            (
              await fetch(url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  Accept: "application/json, text/event-stream",
                },
                body: "{",
              })
            ).status,
            400,
          );
        }
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map((o) => o.name).sort(), [...names].sort());
        for (const { name, inputSchema, annotations } of tools) {
          const write = names.indexOf(name) >= 4;
          assert.equal(inputSchema.additionalProperties, false);
          assert.doesNotMatch(
            JSON.stringify(inputSchema),
            /apiKey|secret|password|passphrase|privateKey/i,
          );
          assert.deepEqual(annotations, {
            readOnlyHint: !write,
            destructiveHint: write,
            idempotentHint: !write,
            openWorldHint: ![names[2], names[3]].includes(name),
          });
          if (write)
            assert.equal(inputSchema.properties.confirmLive.type, "boolean");
        }
        for (const bad of [
          { ...order, apiKey: env.BINANCE_API_KEY },
          { ...order, notional: "1" },
          { ...order, size: "NaN" },
          { ...order, size: 1 },
          { ...order, confirmLive: "true" },
        ]) {
          const r = await call(names[4], bad);
          assert.equal(r.isError, true);
          assert.ok(!JSON.stringify(r).includes(env.BINANCE_API_KEY));
        }
        const get = async (name, args) => {
          const r = await call(name, args);
          assert.ok(!r.isError, JSON.stringify(r.content));
          assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
          if (live)
            assert.match(r.structuredContent.disclosure, /SIEBLY.*0\.1%/);
          return r.structuredContent;
        };
        assert.equal((await get(names[2])).liveEnabled, live);
        const { snapshots } = await get(names[0], {
          exchanges: ["binance"],
          market: "spot",
          symbol: "BTC",
        });
        assert.equal(snapshots[0].ask, "100");
        const evalResult = await get(names[1], order);
        assert.equal(evalResult.approved, true);
        assert.equal(evalResult.roundedOrder.limitPrice, "99.99");
        assert.equal(evalResult.metrics.notional, "10.09899");
        assert.equal((await get(names[4], order)).dryRun, true);
        assert.equal(
          (await get(names[4], { ...order, size: "2", confirmLive: true }))
            .approved,
          false,
        );
        assert.deepEqual(writes, []);
        const r = await get(names[4], { ...order, confirmLive: true });
        assert.equal(r.submitted, live);
        const state = await get(names[3]);
        assert.equal(state.exposure, live ? "10.09899" : "20.19798");
        assert.equal(state.recentAudit.length, live ? 5 : 4);
        assert.equal(
          (await get(names[5], { cancel: "session" })).killSwitch,
          "tripped",
        );
        assert.deepEqual(writes, live ? ["POST"] : []);
        assert.equal(
          (await get(names[4], order)).reasons[0].code,
          "KILL_SWITCH",
        );
        await get(names[5], { cancel: "session", confirmLive: true });
        assert.deepEqual(writes, live ? ["POST", "DELETE"] : []);
        const audit = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
        for (const value of Object.values(env))
          assert.ok(!audit.includes(value));
        assert.ok(
          audit
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .some((entry) => entry.event === "tripped"),
        );
      },
    );
  }

test("echoed credentials cannot escape in private SDK responses or logs", async (t) => {
  const env = credentials("binance");
  const server = await fixture((req) =>
    req.path.endsWith("/order")
      ? { orderId: req.headers["x-mbx-apikey"] }
      : binanceFixture(req),
  );
  t.after(server.close);
  const { call, dir, stop } = await connect("stdio", server.port, {
    live: true,
    env,
  });
  t.after(async () => assert.ok(!(await stop()).includes(env.BINANCE_API_KEY)));
  const result = await call("submit_guarded_order", {
    ...order,
    confirmLive: true,
  });
  const state = await call("get_session_exposure");
  const audit = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
  assert.ok(
    !(JSON.stringify({ result, state }) + audit).includes(env.BINANCE_API_KEY),
  );
  assert.equal(result.structuredContent.error, "SUBMISSION_UNKNOWN");
  assert.equal(state.structuredContent.killSwitch, "tripped");
});
