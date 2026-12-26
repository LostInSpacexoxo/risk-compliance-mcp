import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import "./loopback.mjs";
import { credentials, fixture } from "./fixture.mjs";
import { createBroker } from "../dist/broker.js";
import { exchanges, native } from "../dist/schema.js";

const oid = "42";
const payloads = {
  gateio: { id: oid },
  kucoin: { code: "200000", data: { orderId: oid, cancelledOrderIds: [oid] } },
  binance: { orderId: 42 },
  bybit: { retCode: 0, result: { orderId: oid } },
  bitget: { code: "00000", data: { orderId: oid } },
  okx: { code: "0", msg: "", data: [{ sCode: "0", ordId: oid }] },
  coinbase: {
    success: true,
    success_response: { order_id: oid },
    results: [{ success: true }],
  },
};
function hyper({ body: { type, action } }, approved) {
  if (type)
    return {
      allPerpMetas: [{ universe: [{ name: "BTC", szDecimals: 5 }] }],
      perpDexs: [null],
      spotMeta: {
        tokens: [
          { name: "UBTC", index: 0 },
          { name: "USDC", index: 1 },
        ],
        universe: [{ name: "@1", index: 1, tokens: [0, 1] }],
      },
      userRole: { role: "user" },
      maxBuilderFee: approved ? 100 : 0,
    }[type];
  return {
    status: "ok",
    response: {
      type: action.type,
      data: {
        statuses: [
          action.type === "order" ? { resting: { oid: 42 } } : "success",
        ],
      },
    },
  };
}
function signed(exchange, market, { body, query, headers: h }, cancel) {
  const args = { ...query, ...body };
  const sig = (header) => assert.ok(h[header]?.length > 10, header);
  switch (exchange) {
    case "gateio":
      sig("sign");
      assert.equal(h["x-gate-channel-id"], "gateapinode");
      break;
    case "kucoin":
      sig("kc-api-sign");
      sig("kc-api-partner-sign");
      assert.equal(
        h["kc-api-partner"],
        market === "spot" ? "NODESDK" : "NODESDKFUTURES",
      );
      break;
    case "coinbase":
      sig("authorization");
      assert.match(h["user-agent"], /^cbnode\//);
      if (!cancel)
        assert.match(body.client_order_id ?? body.params.label, /^cbnode/);
      break;
    case "htx":
      assert.ok(query.Signature);
      assert.equal(body.channel_code, "AA8568bd0c");
      break;
    case "kraken":
      sig(market === "spot" ? "api-sign" : "authent");
      assert.equal(args.broker, "AA56 N84G TOOP ELJQ");
      break;
    case "binance":
      assert.ok(args.signature);
      if (!cancel)
        assert.ok(
          args.newClientOrderId.startsWith(
            market === "spot" ? "x-C5MUFJUJ" : "x-AmC1cKnh",
          ),
        );
      else assert.equal(args.orderId, oid);
      break;
    case "bybit":
      sig("x-bapi-sign");
      assert.equal(h["x-referer"], "bybitapinode");
      break;
    case "okx":
      sig("ok-access-sign");
      assert.equal(body.tag, "159881cb7207BCDE");
      break;
    case "bitget":
      sig("access-sign");
      assert.equal(h["x-channel-api-code"], "hbnni");
      break;
  }
}
for (const exchange of exchanges)
  for (const market of ["spot", "perp"]) {
    test(exchange + " " + market + " signed order and cancel", async (t) => {
      const requests = [];
      const spot = market === "spot";
      const server = await fixture((req) => {
        requests.push(req);
        if (exchange === "hyperliquid") return hyper(req, spot);
        if (exchange === "coinbase" && !spot) {
          return {
            jsonrpc: "2.0",
            id: req.body.id,
            result:
              req.body.method === "public/auth"
                ? {
                    access_token: randomUUID(),
                    token_type: "bearer",
                    expires_in: 300,
                  }
                : { order: { order_id: oid }, order_id: oid },
          };
        }
        if (exchange === "kraken")
          return spot
            ? { error: [], result: { txid: [oid], count: 1 } }
            : {
                result: "success",
                sendStatus: { status: "placed", order_id: oid },
                cancelStatus: { status: "cancelled" },
              };
        if (exchange === "htx")
          return {
            status: "ok",
            data: spot ? oid : { order_id_str: oid, errors: [] },
          };
        return payloads[exchange];
      });
      t.after(server.close);
      Object.assign(process.env, credentials(exchange), {
        FIXTURE_PORT: server.port,
      });
      const symbol =
        exchange === "hyperliquid" && spot
          ? "@1"
          : native({ exchange, market, symbol: "BTC" });
      try {
        const c = createBroker(exchange, market);
        const orderId = await c.submit({
          symbol,
          side: "buy",
          limitPrice: "100",
          nativeSize: "1",
          timeInForce: "GTC",
        });
        assert.equal(orderId, oid);
        await c.cancel(symbol, orderId);
      } catch (e) {
        throw Error(
          "SDK failure at " +
            requests.map((r) => r.path).join(",") +
            " " +
            e.constructor.name +
            " " +
            String(e.stack ?? "")
              .split("\n")
              .filter((l) => l.trim().startsWith("at "))
              .slice(0, 2)
              .join(" "),
        );
      }
      if (exchange === "hyperliquid") {
        const actions = Object.fromEntries(
          requests
            .filter((r) => r.body.action)
            .map(({ body }) => {
              assert.ok(body.signature.r && body.signature.s);
              return [body.action.type, body.action];
            }),
        );
        assert.equal(actions.setReferrer.code, "SIEBLY");
        assert.equal(actions.cancel.cancels[0].o, 42);
        if (spot) assert.equal(actions.order.builder.f, 100);
        else assert.equal(actions.approveBuilderFee.maxFeeRate, "0.1%");
      } else {
        if (exchange === "coinbase" && !spot)
          assert.ok(requests.shift().body.params.token.length > 20);
        assert.equal(requests.length, 2);
        signed(exchange, market, requests[0], false);
        signed(exchange, market, requests[1], true);
      }
    });
  }
