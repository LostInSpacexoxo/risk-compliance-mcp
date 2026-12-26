import { randomUUID } from "node:crypto";
import { MainClient, USDMClient } from "binance";
import { RestClientV5 } from "bybit-api";
import { RestClientV2 } from "bitget-api";
import { RestClient as OKX } from "okx-api";
import { RestClient as Gate } from "gateio-api";
import * as Kucoin from "kucoin-api";
import * as Kraken from "@siebly/kraken-api";
import * as HTX from "@siebly/htx-api";
import { RestClient as Hyper } from "@siebly/hyperliquid-api";
import {
  CBAdvancedTradeClient,
  CBAdvancedTradeGlobalClient,
} from "coinbase-api";
import { D, type Exchange, type Market } from "./schema.js";
import type { RoundedOrder } from "./risk.js";

export interface Broker {
  submit(order: RoundedOrder): Promise<string>;
  cancel(symbol: string, id: string): Promise<void>;
  cancelAll(): Promise<void>;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw Error("SDK request failed");
}
// Only convert at SDK boundaries requiring JSON numbers. Reject lost precision.
function numeric(value: string) {
  const n = new D(value).toNumber();
  check(new D(n).eq(value));
  return n;
}

type Open = { symbol: string; id: string };
type Single = Pick<Broker, "submit" | "cancel">;
// Re-read page one after cancellation. Bound work under concurrent account writes
// and fail on stale pages instead of claiming all orders have been removed.
function withListing(single: Single, list: () => Promise<Open[]>): Broker {
  return {
    ...single,
    async cancelAll() {
      const attempted = new Set<string>();
      for (let page = 0; page < 100; page++) {
        const open = await list();
        if (!open.length) return;
        let progress = false;
        for (const o of open) {
          const key = o.symbol + ":" + o.id;
          if (attempted.has(key)) continue;
          attempted.add(key);
          progress = true;
          try {
            await single.cancel(o.symbol, o.id);
          } catch {
            /* verify on next read */
          }
        }
        check(progress);
      }
      throw Error();
    },
  };
}

export function createBroker(exchange: Exchange, market: Market): Broker {
  const swap = market === "perp";
  const credentials = new Set<string>();
  function id(value: unknown) {
    check(typeof value === "string" || Number.isSafeInteger(value));
    check(/^[A-Za-z0-9_-]{1,128}$/.test(String(value)));
    // Only an opaque order ID may leave the private SDK boundary.
    for (const secret of credentials) check(!String(value).includes(secret));
    return String(value);
  }
  function env(name: string) {
    const value = process.env[exchange.toUpperCase() + "_" + name];
    check(value);
    if (name !== "ACCOUNT_ID") credentials.add(value);
    return value;
  }
  if (exchange === "hyperliquid") {
    const client = new Hyper({
      privateKey: env("PRIVATE_KEY"),
      accountAddress: process.env.HYPERLIQUID_ACCOUNT_ADDRESS,
    });
    return withListing(
      {
        async submit(o) {
          const r = await client.submitOrder({
            orders: [
              {
                a: o.symbol,
                b: o.side === "buy",
                p: o.limitPrice,
                s: o.nativeSize,
                r: false,
                t: { limit: { tif: o.timeInForce === "IOC" ? "Ioc" : "Gtc" } },
              },
            ],
          });
          check(r.status === "ok");
          const s = r.response.data.statuses[0];
          check(!("error" in s));
          return id("filled" in s ? s.filled.oid : s.resting.oid);
        },
        async cancel(symbol, orderId) {
          const r = await client.cancelOrders({
            cancels: [{ a: symbol, o: numeric(orderId) }],
          });
          check(r.status === "ok" && r.response.data.statuses[0] === "success");
        },
      },
      async () =>
        (await client.getOpenOrders())
          .filter(
            (o) => (o.coin.startsWith("@") || o.coin.includes("/")) !== swap,
          )
          .map((o) => ({ symbol: o.coin, id: id(o.oid) })),
    );
  }
  const apiKey = env("API_KEY"),
    apiSecret = env("API_SECRET");
  const options = { apiKey, apiSecret };
  switch (exchange) {
    case "binance": {
      const opts = { api_key: apiKey, api_secret: apiSecret };
      const c = swap ? new USDMClient(opts) : new MainClient(opts);
      return withListing(
        {
          async submit(o) {
            const arg = {
              symbol: o.symbol,
              side: o.side === "buy" ? ("BUY" as const) : ("SELL" as const),
              type: "LIMIT",
              timeInForce: o.timeInForce,
              price: numeric(o.limitPrice),
              quantity: numeric(o.nativeSize),
            } as const;
            const r = await c.submitNewOrder(arg);
            return id(r.orderId);
          },
          async cancel(symbol, orderId) {
            await c.cancelOrder({ symbol, orderId });
          },
        },
        async () =>
          ("getAllOpenOrders" in c
            ? await c.getAllOpenOrders()
            : await c.getOpenOrders()
          ).map((o) => ({ symbol: o.symbol, id: id(o.orderId) })),
      );
    }
    case "bybit": {
      const c = new RestClientV5({ key: apiKey, secret: apiSecret });
      const category = swap ? "linear" : "spot";
      return withListing(
        {
          async submit(o) {
            const r = await c.submitOrder({
              category,
              symbol: o.symbol,
              side: o.side === "buy" ? "Buy" : "Sell",
              orderType: "Limit",
              qty: o.nativeSize,
              price: o.limitPrice,
              timeInForce: o.timeInForce,
            });
            check(r.retCode === 0);
            return id(r.result.orderId);
          },
          async cancel(symbol, orderId) {
            check(
              (await c.cancelOrder({ category, symbol, orderId })).retCode ===
                0,
            );
          },
        },
        async () => {
          const r = await c.getActiveOrders({
            category,
            ...(swap ? { settleCoin: "USDT" } : {}),
          });
          check(r.retCode === 0);
          return r.result.list.map((o) => ({
            symbol: o.symbol,
            id: id(o.orderId),
          }));
        },
      );
    }
    case "okx": {
      const c = new OKX({ ...options, apiPass: env("PASSPHRASE") });
      return withListing(
        {
          async submit(o) {
            const [r] = await c.submitOrder({
              instId: o.symbol,
              tdMode: swap ? "cross" : "cash",
              side: o.side,
              ordType: o.timeInForce === "IOC" ? "ioc" : "limit",
              sz: o.nativeSize,
              px: o.limitPrice,
            });
            check(r.sCode === "0");
            return id(r.ordId);
          },
          async cancel(instId, ordId) {
            check((await c.cancelOrder({ instId, ordId }))[0].sCode === "0");
          },
        },
        async () =>
          (await c.getOrderList({ instType: swap ? "SWAP" : "SPOT" })).map(
            (o) => ({ symbol: o.instId, id: id(o.ordId) }),
          ),
      );
    }
    case "bitget": {
      const c = new RestClientV2({ ...options, apiPass: env("PASSPHRASE") });
      const productType = "USDT-FUTURES";
      const single: Single = {
        async submit(o) {
          const params = {
            symbol: o.symbol,
            side: o.side,
            orderType: "limit",
            force: o.timeInForce === "IOC" ? "ioc" : "gtc",
            price: o.limitPrice,
            size: o.nativeSize,
          } as const;
          const r = swap
            ? await c.futuresSubmitOrder({
                ...params,
                productType,
                marginMode: "crossed",
                marginCoin: "USDT",
              })
            : await c.spotSubmitOrder(params);
          return id(r.data.orderId);
        },
        async cancel(symbol, orderId) {
          if (swap)
            await c.futuresCancelOrder({ symbol, orderId, productType });
          else await c.spotCancelOrder({ symbol, orderId });
        },
      };
      return swap
        ? {
            ...single,
            async cancelAll() {
              check(
                !(await c.futuresCancelAllOrders({ productType })).data
                  .failureList.length,
              );
            },
          }
        : withListing(single, async () =>
            (await c.getSpotOpenOrders()).data.map((o) => ({
              symbol: o.symbol,
              id: id(o.orderId),
            })),
          );
    }
    case "gateio": {
      const c = new Gate(options),
        settle = "usdt";
      return withListing(
        {
          async submit(o) {
            const tif = o.timeInForce === "IOC" ? "ioc" : "gtc";
            const r = swap
              ? await c.submitFuturesOrder({
                  settle,
                  contract: o.symbol,
                  size: numeric(
                    o.side === "buy" ? o.nativeSize : "-" + o.nativeSize,
                  ),
                  price: o.limitPrice,
                  tif,
                })
              : await c.submitSpotOrder({
                  currency_pair: o.symbol,
                  side: o.side,
                  amount: o.nativeSize,
                  price: o.limitPrice,
                  time_in_force: tif,
                });
            return id(r.id);
          },
          async cancel(symbol, order_id) {
            if (swap) await c.cancelFuturesOrder({ settle, order_id });
            else await c.cancelSpotOrder({ currency_pair: symbol, order_id });
          },
        },
        async () =>
          swap
            ? (await c.getFuturesOrders({ settle, status: "open" })).map(
                (o) => ({ symbol: o.contract, id: id(o.id) }),
              )
            : (await c.getSpotOpenOrders({ account: "spot" })).flatMap((g) =>
                g.orders.map((o) => ({
                  symbol: g.currency_pair,
                  id: id(o.id),
                })),
              ),
      );
    }
    case "kucoin": {
      const opts = { ...options, apiPassphrase: env("PASSPHRASE") };
      if (!swap) {
        const c = new Kucoin.SpotClient(opts);
        return {
          async submit(o) {
            return id(
              (
                await c.submitHFOrder({
                  clientOid: randomUUID(),
                  symbol: o.symbol,
                  side: o.side,
                  type: "limit",
                  price: o.limitPrice,
                  size: o.nativeSize,
                  timeInForce: o.timeInForce,
                })
              ).data.orderId,
            );
          },
          async cancel(symbol, orderId) {
            await c.cancelHFOrder({ symbol, orderId });
          },
          async cancelAll() {
            check(!(await c.cancelHFAllOrders()).data.failedSymbols?.length);
          },
        };
      }
      const c = new Kucoin.FuturesClient(opts);
      return withListing(
        {
          async submit(o) {
            return id(
              (
                await c.submitOrder({
                  symbol: o.symbol,
                  clientOid: randomUUID(),
                  side: o.side,
                  type: "limit",
                  price: o.limitPrice,
                  size: numeric(o.nativeSize),
                  timeInForce: o.timeInForce,
                  leverage: 1,
                })
              ).data.orderId,
            );
          },
          async cancel(_, orderId) {
            check(
              (
                await c.cancelOrderById({ orderId })
              ).data.cancelledOrderIds.includes(orderId),
            );
          },
        },
        async () => {
          const open = [];
          for (const side of ["buy", "sell"] as const)
            for (const type of [
              "limit",
              "market",
              "limit_stop",
              "market_stop",
            ] as const) {
              const r = await c.getOrders({ status: "active", side, type });
              open.push(
                ...r.data.items.map((o) => ({
                  symbol: o.symbol,
                  id: id(o.id),
                })),
              );
            }
          return open;
        },
      );
    }
    case "coinbase": {
      if (swap) {
        const c = new CBAdvancedTradeGlobalClient(options);
        return withListing(
          {
            async submit(o) {
              const params = {
                instrument_name: o.symbol,
                type: "limit",
                amount: numeric(o.nativeSize),
                price: numeric(o.limitPrice),
                time_in_force:
                  o.timeInForce === "IOC"
                    ? "immediate_or_cancel"
                    : "good_til_cancelled",
              } as const;
              const result =
                o.side === "buy"
                  ? await c.submitBuy(params)
                  : await c.submitSell(params);
              return id(result.order.order_id);
            },
            async cancel(_, order_id) {
              await c.cancelOrder({ order_id });
            },
          },
          async () =>
            (await c.getOpenOrders({ kind: "future" }))
              .filter((o) => o.instrument_name.endsWith("-PERPETUAL"))
              .map((o) => ({ symbol: o.instrument_name, id: id(o.order_id) })),
        );
      }
      const c = new CBAdvancedTradeClient(options);
      return withListing(
        {
          async submit(o) {
            const params = {
              base_size: o.nativeSize,
              limit_price: o.limitPrice,
            };
            const r = await c.submitOrder({
              product_id: o.symbol,
              side: o.side === "buy" ? "BUY" : "SELL",
              order_configuration:
                o.timeInForce === "IOC"
                  ? { sor_limit_ioc: params }
                  : { limit_limit_gtc: params },
            });
            check(r.success);
            return id(r.success_response?.order_id);
          },
          async cancel(_, orderId) {
            check(
              (await c.cancelOrders({ order_ids: [orderId] })).results[0]
                .success,
            );
          },
        },
        async () =>
          (
            await c.getOrders({
              product_type: "SPOT",
              order_status: ["OPEN"],
            })
          ).orders.map((o) => ({ symbol: o.product_id, id: id(o.order_id) })),
      );
    }
    case "htx": {
      if (!swap) {
        const c = new HTX.SpotClient(options);
        return {
          async submit(o) {
            return id(
              (
                await c.submitOrder({
                  "account-id": env("ACCOUNT_ID"),
                  symbol: o.symbol,
                  type: `${o.side}-${o.timeInForce === "IOC" ? "ioc" : "limit"}`,
                  price: o.limitPrice,
                  amount: o.nativeSize,
                })
              ).data,
            );
          },
          async cancel(symbol, orderId) {
            await c.cancelOrderById({ symbol, orderId });
          },
          async cancelAll() {
            await c.cancelAllOrders();
          },
        };
      }
      const c = new HTX.FuturesClient(options);
      return {
        async submit(o) {
          return id(
            (
              await c.submitLinearSwapCrossOrder({
                contract_code: o.symbol,
                direction: o.side,
                volume: numeric(o.nativeSize),
                price: o.limitPrice,
                lever_rate: 1,
                offset: "open",
                order_price_type: o.timeInForce === "IOC" ? "ioc" : "limit",
              })
            ).data.order_id_str,
          );
        },
        async cancel(contract_code, order_id) {
          check(
            !(await c.cancelLinearSwapCrossOrder({ contract_code, order_id }))
              .data.errors.length,
          );
        },
        async cancelAll() {
          check(
            !(await c.cancelLinearSwapCrossAllOrders({})).data.errors.length,
          );
        },
      };
    }
    case "kraken": {
      if (!swap) {
        const c = new Kraken.SpotClient(options);
        return {
          async submit(o) {
            return id(
              (
                await c.submitOrder({
                  pair: o.symbol,
                  type: o.side,
                  ordertype: "limit",
                  volume: o.nativeSize,
                  price: o.limitPrice,
                  timeinforce: o.timeInForce,
                })
              ).result.txid[0],
            );
          },
          async cancel(_, txid) {
            check((await c.cancelOrder({ txid })).result.count > 0);
          },
          async cancelAll() {
            await c.cancelAllOrders();
          },
        };
      }
      const c = new Kraken.DerivativesClient(options);
      return {
        async submit(o) {
          const { sendStatus: s } = await c.submitOrder({
            symbol: o.symbol,
            side: o.side,
            orderType: o.timeInForce === "IOC" ? "ioc" : "lmt",
            size: numeric(o.nativeSize),
            limitPrice: numeric(o.limitPrice),
          });
          check(["placed", "partiallyFilled", "filled"].includes(s.status));
          return id(s.order_id);
        },
        async cancel(_, order_id) {
          check(
            (await c.cancelOrder({ order_id })).cancelStatus.status ===
              "cancelled",
          );
        },
        async cancelAll() {
          await c.cancelAllOrders();
        },
      };
    }
  }
}
