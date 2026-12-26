import { z } from "zod";
import { Decimal } from "decimal.js";

export const D = Decimal.clone({ precision: 90, rounding: Decimal.ROUND_DOWN });
export const exchanges = [
  "gateio",
  "kucoin",
  "coinbase",
  "hyperliquid",
  "kraken",
  "htx",
  "binance",
  "bybit",
  "okx",
  "bitget",
] as const;
const exchange = z.enum(exchanges);
const market = z.enum(["spot", "perp"]);
const symbol = z
  .string()
  .regex(/^(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}|@[0-9]{1,9})$/);
const positive = z
  .string()
  .regex(/^(0|[1-9]\d{0,15})(\.\d{1,20})?$/)
  .refine((v) => /[1-9]/.test(v));
const venue = { exchange, market };
const proposal = {
  ...venue,
  symbol,
  side: z.enum(["buy", "sell"]),
  orderType: z.enum(["limit", "market"]),
  size: positive.optional(),
  notional: positive.optional(),
  limitPrice: positive.optional(),
};
function valid(o: z.infer<z.ZodObject<typeof proposal>>) {
  return (
    (o.size === undefined) !== (o.notional === undefined) &&
    (o.orderType === "limit") === (o.limitPrice !== undefined)
  );
}
const list = z
  .array(exchange)
  .min(1)
  .max(10)
  .refine((v) => new Set(v).size === v.length);
export const schemas = {
  get_market_risk_snapshot: z.strictObject({
    exchanges: list,
    market,
    symbol,
    depth: z.number().int().min(1).max(50).default(20),
  }),
  evaluate_pretrade_risk: z.strictObject(proposal).refine(valid),
  get_risk_policy: z.strictObject({}),
  get_session_exposure: z.strictObject({}),
  submit_guarded_order: z
    .strictObject({ ...proposal, confirmLive: z.boolean().default(false) })
    .refine(valid),
  trip_kill_switch: z
    .strictObject({
      cancel: z.enum(["none", "session", "exchange"]).default("none"),
      exchange: exchange.optional(),
      market: z.union([market, z.literal("all")]).optional(),
      confirmLive: z.boolean().default(false),
    })
    .refine((v) =>
      v.cancel === "exchange"
        ? !!v.exchange && !!v.market
        : !v.exchange && !v.market,
    ),
};
export type Exchange = (typeof exchanges)[number];
export type Market = z.infer<typeof market>;
export type Order = z.infer<typeof schemas.evaluate_pretrade_risk>;
export type Instrument = Pick<Order, "exchange" | "market" | "symbol">;
export type Trip = z.infer<typeof schemas.trip_kill_switch>;
export type Tool = keyof typeof schemas;

// A bare base selects the venue's default USD or USDT product.
export function native({ exchange, market, symbol }: Instrument) {
  const perp = market === "perp";
  if (!["BTC", "ETH"].includes(symbol)) return symbol;
  const base = symbol === "BTC" ? "XBT" : symbol;
  switch (exchange) {
    case "gateio":
      return symbol + "_USDT";
    case "kucoin":
      return perp ? base + "USDTM" : symbol + "-USDT";
    case "coinbase":
      return symbol + (perp ? "_USDC-PERPETUAL" : "-USD");
    case "kraken":
      return (perp ? "PF_" : "") + base + "USD";
    case "htx":
      return perp ? symbol + "-USDT" : symbol.toLowerCase() + "usdt";
    case "hyperliquid":
      return perp ? symbol : symbol === "BTC" ? "UBTC/USDC" : "UETH/USDC";
    case "okx":
      return symbol + "-USDT" + (perp ? "-SWAP" : "");
    default:
      return symbol + "USDT";
  }
}
export const policySchema = z.strictObject({
  maxOrderNotional: positive.default("100"),
  maxSessionNotional: positive.default("500"),
  maxSlippageBps: positive
    .pipe(z.string().refine((v) => new D(v).lt(10000)))
    .default("25"),
  maxSpreadBps: positive.default("20"),
  allowedExchanges: list.default([...exchanges]),
  allowedSymbols: z.array(symbol).min(1).default(["BTC", "ETH"]),
});
export type Policy = z.infer<typeof policySchema>;
