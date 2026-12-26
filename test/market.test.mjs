import test from "node:test";
import assert from "node:assert/strict";
import "./loopback.mjs";
import { fixture, binanceBook, binanceFixture } from "./fixture.mjs";
import { D, exchanges, native } from "../dist/schema.js";
import { getMarketRiskSnapshot } from "../dist/index.js";

const { bids, asks } = binanceBook;
const prices = { markPrice: "100", indexPrice: "99", fundingRate: "0.0001" };
function response(exchange, market, req) {
  const { path, body } = req;
  const symbol = native({ exchange, market, symbol: "BTC" });
  const spot = market === "spot";
  switch (exchange) {
    case "binance": {
      if (path.includes("premiumIndex"))
        return { ...prices, lastFundingRate: prices.fundingRate };
      const r = binanceFixture(req);
      if (r.symbols) r.symbols[0].contractType = "PERPETUAL";
      return r;
    }
    case "gateio": {
      const map = (rows) => rows.map(([p, s]) => ({ p, s }));
      if (path.endsWith("/order_book"))
        return spot ? binanceBook : { bids: map(bids), asks: map(asks) };
      return spot
        ? { precision: 2, amount_precision: 3, min_quote_amount: "5" }
        : {
            order_price_round: "0.01",
            order_size_min: 1,
            quanto_multiplier: "0.001",
            mark_price: "100",
            index_price: "99",
            funding_rate: "0.0001",
          };
    }
    case "kucoin":
      return {
        code: "200000",
        data: path.includes("level2")
          ? binanceBook
          : spot
            ? {
                priceIncrement: "0.01",
                baseIncrement: "0.001",
                baseMinSize: "0.001",
                minFunds: "5",
              }
            : {
                ...prices,
                quoteCurrency: "USDT",
                tickSize: 0.01,
                lotSize: 1,
                multiplier: 0.001,
                fundingFeeRate: 0.0001,
              },
      };
    case "coinbase": {
      const map = (rows) => rows.map(([price, size]) => ({ price, size }));
      if (spot)
        return path.includes("product_book")
          ? { pricebook: { bids: map(bids), asks: map(asks) } }
          : {
              product_type: "SPOT",
              price_increment: "0.01",
              base_increment: "0.001",
              base_min_size: "0.001",
              quote_min_size: "5",
            };
      return {
        jsonrpc: "2.0",
        id: body.id,
        result: body.method.includes("order_book")
          ? {
              bids,
              asks,
              mark_price: 100,
              index_price: 99,
              current_funding: 0.0001,
            }
          : {
              tick_size: 0.01,
              min_trade_amount: 0.001,
              settlement_period: "perpetual",
              is_active: true,
            },
      };
    }
    case "hyperliquid": {
      const meta = { universe: [{ name: "BTC", szDecimals: 3 }] };
      const map = (rows) => rows.map(([px, sz]) => ({ px, sz }));
      return {
        allPerpMetas: [meta],
        perpDexs: [null],
        spotMeta: {
          tokens: [
            { index: 0, name: "UBTC", szDecimals: 3 },
            { index: 1, name: "USDC" },
          ],
          universe: [{ name: "@1", index: 1, tokens: [0, 1] }],
        },
        l2Book: { levels: [map(bids), map(asks)] },
        metaAndAssetCtxs: [
          meta,
          [{ markPx: "100", oraclePx: "99", funding: "0.0001" }],
        ],
      }[body.type];
    }
    case "kraken":
      return spot
        ? {
            error: [],
            result: {
              XXBTZUSD: path.endsWith("Depth")
                ? binanceBook
                : {
                    tick_size: "0.01",
                    lot_decimals: 3,
                    ordermin: "0.001",
                    costmin: "5",
                  },
            },
          }
        : {
            result: "success",
            orderBook: binanceBook,
            ticker: { ...prices, tag: "perpetual" },
            instruments: [
              { symbol, contractValueTradePrecision: 3, tickSize: 0.01 },
            ],
          };
    case "htx": {
      if (path.endsWith("depth")) return { status: "ok", tick: binanceBook };
      const info = {
        symbol,
        pp: 2,
        ap: 3,
        minov: "5",
        contract_code: symbol,
        price_tick: 0.01,
        contract_size: 0.001,
        close: 100,
        index_price: 99,
      };
      return {
        status: "ok",
        data: path.endsWith("funding_rate")
          ? { funding_rate: "0.0001" }
          : [info],
      };
    }
    case "bybit":
      return {
        retCode: 0,
        result: path.endsWith("orderbook")
          ? { b: bids, a: asks }
          : {
              list: [
                {
                  symbol,
                  status: "Trading",
                  ...prices,
                  priceFilter: { tickSize: "0.01" },
                  lotSizeFilter: {
                    minOrderQty: "0.001",
                    ...(spot
                      ? { basePrecision: "0.001", minOrderAmt: "5" }
                      : { qtyStep: "0.001", minNotionalValue: "5" }),
                  },
                },
              ],
            },
      };
    case "okx":
      return {
        code: "0",
        msg: "",
        data: [
          {
            bids,
            asks,
            instId: symbol,
            ctType: "linear",
            tickSz: "0.01",
            lotSz: spot ? "0.001" : "1",
            minSz: "1",
            ctVal: "0.001",
            markPx: "100",
            idxPx: "99",
            fundingRate: "0.0001",
          },
        ],
      };
    case "bitget":
      return {
        code: "00000",
        data: /orderbook|depth/.test(path)
          ? binanceBook
          : [
              {
                symbol,
                ...prices,
                pricePrecision: "2",
                quantityPrecision: "3",
                minTradeAmount: "0.001",
                minTradeUSDT: "5",
                pricePlace: "2",
                priceEndStep: "1",
                sizeMultiplier: "0.001",
                minTradeNum: "0.001",
              },
            ],
      };
  }
}
for (const exchange of exchanges)
  for (const market of ["spot", "perp"]) {
    test(exchange + " " + market + " keyless snapshot", async (t) => {
      const requests = [];
      const server = await fixture((req) => {
        requests.push(req);
        return response(exchange, market, req);
      });
      t.after(server.close);
      process.env.FIXTURE_PORT = server.port;
      const b = await getMarketRiskSnapshot(
        { exchange, market, symbol: "BTC" },
        1,
      );
      assert.ok(requests.length >= 2);
      for (const r of requests)
        assert.doesNotMatch(
          Object.keys(r.headers).join(" "),
          /authorization|api-key|access-key|api-sign/i,
        );
      assert.equal(b.bid, "99.99");
      assert.equal(b.ask, "100");
      assert.equal(b.asks.length, 1);
      assert.equal(b.rules.tickSize, "0.01");
      assert.equal(
        new D(b.rules.lotSize).mul(b.rules.contractSize).toString(),
        "0.001",
      );
      if (market === "perp") {
        assert.equal(b.index, "99");
        assert.equal(b.mark, "100");
        assert.equal(b.funding, "0.0001");
      }
    });
  }
