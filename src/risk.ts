import {
  D,
  native,
  policySchema,
  schemas,
  type Order,
  type Policy,
} from "./schema.js";
import { hyperTick, type Snapshot } from "./book.js";
import { getMarketRiskSnapshot } from "./market.js";

export type RoundedOrder = {
  symbol: string;
  side: Order["side"];
  size: string;
  nativeSize: string;
  limitPrice: string;
  timeInForce: "GTC" | "IOC";
};
export type Rejection = { code: string; limit?: string; actual?: string };
export type Decision = {
  approved: boolean;
  reasons: Rejection[];
  roundedOrder: RoundedOrder | null;
  metrics: null | {
    spreadBps: string;
    slippageBps: string;
    vwap: string;
    notional: string;
    projectedExposure: string;
    estimatedNotional: string;
  };
};
export function reject(code: string): Decision {
  return {
    approved: false,
    reasons: [{ code }],
    roundedOrder: null,
    metrics: null,
  };
}

export function evaluateBook(
  order: Order,
  b: Snapshot,
  policy: Policy,
  exposure: string,
): Decision {
  const {
    tickSize,
    lotSize,
    minSize,
    minNotional,
    contractSize,
    maxPriceDecimals,
  } = b.rules;
  const buy = order.side === "buy";
  const levels = buy ? b.asks : b.bids;
  const best = new D(levels[0][0]);
  const requested = new D(order.limitPrice ?? best);
  const tick =
    maxPriceDecimals === undefined
      ? new D(tickSize)
      : hyperTick(requested, maxPriceDecimals);
  const price = requested
    .div(tick)
    .toDecimalPlaces(0, buy ? D.ROUND_FLOOR : D.ROUND_CEIL)
    .mul(tick);
  if (price.isZero()) return reject("PRICE_BELOW_TICK");

  const step = new D(lotSize).mul(contractSize);
  const desired = order.size
    ? new D(order.size)
    : new D(order.notional!).div(price);
  const size = desired.div(step).floor().mul(step);
  const nativeSize = size.div(contractSize);
  if (size.isZero() || nativeSize.lt(minSize)) return reject("BELOW_MIN_SIZE");
  let remaining = size,
    cost = new D(0),
    worst = best;
  for (const [p, q] of levels) {
    const take = D.min(remaining, q);
    worst = new D(p);
    cost = cost.plus(take.mul(worst));
    remaining = remaining.minus(take);
    if (remaining.isZero()) break;
  }
  if (remaining.gt(0)) return reject("INSUFFICIENT_DEPTH");

  // Bound market orders by the last visible fill price. Never send an unpriced order.
  const limit = order.limitPrice ? price : worst;
  const vwap = cost.div(size);
  const slippage = cost
    .minus(best.mul(size))
    .abs()
    .mul(10000)
    .div(best.mul(size));
  const reserved = (buy ? limit : D.max(limit, best)).mul(size);
  const projected = reserved.plus(exposure);
  const reasons: Rejection[] = [];
  function cap(code: string, value: InstanceType<typeof D>, limit: string) {
    if (value.gt(limit)) reasons.push({ code, limit, actual: value.toFixed() });
  }
  cap("SPREAD", new D(b.spreadBps), policy.maxSpreadBps);
  cap("SLIPPAGE", slippage, policy.maxSlippageBps);
  cap("ORDER_CAP", reserved, policy.maxOrderNotional);
  cap("SESSION_CAP", projected, policy.maxSessionNotional);
  if (order.notional) cap("REQUESTED_NOTIONAL", reserved, order.notional);
  if (limit.mul(size).lt(minNotional))
    reasons.push({
      code: "BELOW_MIN_NOTIONAL",
      actual: limit.mul(size).toFixed(),
      limit: minNotional,
    });
  return {
    approved: !reasons.length,
    reasons,
    roundedOrder: {
      symbol: b.symbol,
      side: order.side,
      size: size.toFixed(),
      nativeSize: nativeSize.toFixed(),
      limitPrice: limit.toFixed(),
      timeInForce: order.limitPrice ? "GTC" : "IOC",
    },
    metrics: {
      spreadBps: b.spreadBps,
      slippageBps: slippage.toFixed(),
      vwap: vwap.toFixed(),
      notional: reserved.toFixed(),
      projectedExposure: projected.toFixed(),
      estimatedNotional: cost.toFixed(),
    },
  };
}

export async function evaluatePretradeRisk(
  input: Order,
  settings: Partial<Policy> = {},
  exposure = "0",
  snapshot = getMarketRiskSnapshot,
): Promise<Decision> {
  const o = schemas.evaluate_pretrade_risk.parse(input),
    policy = policySchema.parse(settings);
  const used = new D(exposure);
  if (!used.isFinite() || used.lt(0)) return reject("INVALID_EXPOSURE");
  if (!policy.allowedExchanges.includes(o.exchange))
    return reject("EXCHANGE_DENIED");
  if (
    !policy.allowedSymbols.some(
      (symbol) => native({ ...o, symbol }) === native(o),
    )
  )
    return reject("SYMBOL_DENIED");
  try {
    return evaluateBook(o, await snapshot(o, 50), policy, exposure);
  } catch {
    return reject("DATA_UNAVAILABLE");
  }
}
