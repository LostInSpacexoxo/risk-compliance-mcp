import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { book, hyperTick, rules } from "../dist/book.js";
import { D, policySchema } from "../dist/schema.js";
import { evaluateBook, evaluatePretradeRisk } from "../dist/risk.js";
import { Session } from "../dist/session.js";

const order = {
  exchange: "binance",
  symbol: "BTC",
  market: "spot",
  side: "buy",
  orderType: "market",
  size: "1.507",
};
const policy = policySchema.parse({ maxOrderNotional: "200" });
const raw = {
  asks: [
    ["100", "1"],
    ["100.20", "2"],
  ],
  bids: [
    ["99.90", "2"],
    ["99.80", "1"],
  ],
};
const snapshot = () =>
  book(
    { exchange: "binance", symbol: "BTCUSDT", market: "spot" },
    20,
    raw,
    rules("0.05", "0.01", "0.02", "5"),
  );
const evaluate = (props = {}, settings = {}, exposure = "0") =>
  evaluateBook(
    { ...order, ...props },
    snapshot(),
    { ...policy, ...settings },
    exposure,
  );
test("decimal depth walk, bounded market, tick direction, notional and contract units", () => {
  const r = evaluate();
  assert.ok(r.approved);
  assert.equal(r.roundedOrder.limitPrice, "100.2");
  assert.equal(r.roundedOrder.size, "1.5");
  assert.equal(r.metrics.estimatedNotional, "150.1");
  assert.equal(r.metrics.notional, "150.3");
  assert.equal(r.metrics.slippageBps, new D(1000).div(150).toFixed());
  const limit = {
    orderType: "limit",
    limitPrice: "99.901",
    size: undefined,
    notional: "100",
  };
  assert.equal(evaluate(limit).roundedOrder.limitPrice, "99.9");
  assert.equal(
    evaluate({ ...limit, side: "sell" }).roundedOrder.limitPrice,
    "99.95",
  );
  assert.equal(evaluate(limit).roundedOrder.nativeSize, "1");
  const b = book(
    { exchange: "gateio", market: "perp", symbol: "BTC_USDT" },
    5,
    { asks: [[100, 1000]], bids: [[99, 1000]] },
    rules("0.05", 1, 1, 0, "0.001"),
    { mark: "100", index: "100", funding: "0" },
  );
  assert.equal(
    evaluateBook({ ...order, size: "0.00599" }, b, policy, "0").roundedOrder
      .nativeSize,
    "5",
  );
  assert.equal(hyperTick(new D("1234.56"), 4).toFixed(), "0.1");
  assert.equal(hyperTick(new D("123456"), 4).toFixed(), "1");
});
test("risk controls fail closed with structured reasons", async () => {
  for (const [params, code] of [
    [{ size: "4" }, "INSUFFICIENT_DEPTH"],
    [{ size: "0.019" }, "BELOW_MIN_SIZE"],
    [{ size: "0.02" }, "BELOW_MIN_NOTIONAL"],
    [{ size: "2" }, "ORDER_CAP"],
  ]) {
    assert.ok(evaluate(params).reasons.some((r) => r.code === code));
  }
  assert.deepEqual(
    evaluate(
      {},
      { maxSlippageBps: "6", maxSpreadBps: "10" },
      "350",
    ).reasons.map((r) => r.code),
    ["SPREAD", "SLIPPAGE", "SESSION_CAP"],
  );
  for (const [settings, code] of [
    [{ allowedExchanges: ["htx"] }, "EXCHANGE_DENIED"],
    [{ allowedSymbols: ["ETH"] }, "SYMBOL_DENIED"],
    [{}, "DATA_UNAVAILABLE"],
  ]) {
    const r = await evaluatePretradeRisk(order, settings, "0", async () => {
      throw Error();
    });
    assert.equal(r.reasons[0].code, code);
  }
  assert.throws(() =>
    book(order, 1, { bids: [[110, 1]], asks: [[100, 1]] }, snapshot().rules),
  );
  assert.throws(() => rules("0", 1, 1, 0));
  assert.throws(() => policySchema.parse({ maxOrderNotional: "Infinity" }));
});

function setup(t, broker, snap = snapshot) {
  const dir = mkdtempSync(join(tmpdir(), "risk-session-"));
  const session = new Session(
    { ...policy, maxSessionNotional: "300" },
    true,
    dir,
    snap,
    () => broker,
  );
  t.after(async () => {
    await session.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    session,
    read: () => readFileSync(join(dir, readdirSync(dir)[0]), "utf8"),
    submit: () =>
      session.call("submit_guarded_order", { ...order, confirmLive: true }),
  };
}
test("concurrent submissions reserve once and exchange-wide cancellation requires explicit scope", async (t) => {
  let submitted = 0,
    canceled = 0;
  const { session, submit } = setup(t, {
    async submit() {
      submitted++;
      return randomUUID();
    },
    async cancelAll() {
      canceled++;
    },
  });
  const [a, b] = await Promise.all([submit(), submit()]);
  assert.equal(a.submitted, true);
  assert.equal(b.reasons[0].code, "SESSION_CAP");
  assert.equal(submitted, 1);
  await assert.rejects(
    session.call("trip_kill_switch", { cancel: "exchange", confirmLive: true }),
  );
  const args = {
    cancel: "exchange",
    exchange: order.exchange,
    market: order.market,
  };
  await session.call("trip_kill_switch", args);
  assert.equal(canceled, 0);
  await session.call("trip_kill_switch", { ...args, confirmLive: true });
  assert.equal(canceled, 1);
  assert.equal(
    (await session.call("get_session_exposure", {})).exposure,
    "150.3",
  );
});
test("a trip during an outstanding market read prevents dispatch", async (t) => {
  const started = Promise.withResolvers(),
    pending = Promise.withResolvers();
  const { session, submit } = setup(t, {}, () => {
    started.resolve();
    return pending.promise;
  });
  const result = submit();
  await started.promise;
  const trip = session.call("trip_kill_switch", {});
  pending.resolve(snapshot());
  assert.equal((await result).reasons[0].code, "KILL_SWITCH");
  await trip;
});
test("ambiguous submissions latch, retain exposure, and do not echo SDK exceptions", async (t) => {
  const opaque = randomUUID();
  const { session, read, submit } = setup(t, {
    async submit() {
      throw Error(opaque);
    },
  });
  const result = await submit();
  assert.equal(result.submitted, null);
  assert.equal((await submit()).reasons[0].code, "KILL_SWITCH");
  const state = await session.call("get_session_exposure", {});
  assert.equal(state.exposure, "150.3");
  assert.ok(!(read() + JSON.stringify({ result, state })).includes(opaque));
});
test("explicit all-market cancellation attempts both markets despite partial failure", async (t) => {
  const calls = [];
  const { session } = setup(t, {
    async cancelAll() {
      calls.push("attempt");
      if (calls.length === 1) throw Error();
    },
  });
  const result = await session.call("trip_kill_switch", {
    cancel: "exchange",
    exchange: "binance",
    market: "all",
    confirmLive: true,
  });
  assert.deepEqual(
    result.cancellations.map((c) => [c.market, c.status]),
    [
      ["spot", "failed"],
      ["perp", "requested"],
    ],
  );
  assert.equal(calls.length, 2);
});
