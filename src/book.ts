import { D, type Instrument } from "./schema.js";
import type { Decimal } from "decimal.js";
type Value = Decimal.Value;
export type Level = [string, string];
export type Rules = {
  tickSize: string;
  lotSize: string;
  minSize: string;
  minNotional: string;
  contractSize: string;
  maxPriceDecimals?: number;
};
export function dec(x: unknown, zero = false) {
  if (typeof x !== "string" && typeof x !== "number" && !(x instanceof D))
    throw Error();
  const v = new D(x);
  if (
    !v.isFinite() ||
    v.e > 30 ||
    v.e < -30 ||
    v.lt(0) ||
    (!zero && v.isZero())
  )
    throw Error();
  return v;
}
export function unit(places: unknown) {
  const p = dec(places, true);
  if (!p.isInteger() || p.gt(24)) throw Error();
  return new D(10).pow(p.neg());
}
export function rules(
  tick: unknown,
  lot: unknown,
  min: unknown,
  notional: unknown,
  contract: unknown = "1",
): Rules {
  return {
    tickSize: dec(tick).toFixed(),
    lotSize: dec(lot).toFixed(),
    minSize: dec(min, true).toFixed(),
    minNotional: dec(notional, true).toFixed(),
    contractSize: dec(contract).toFixed(),
  };
}
export function hyperTick(price: Decimal, places: number) {
  return D.max(unit(places), D.min(1, new D(10).pow(new D(price.e).minus(4))));
}
function levels(
  rows: unknown,
  descending: boolean,
  contract: string,
  depth: number,
): Level[] {
  if (!Array.isArray(rows) || !rows.length) throw Error();
  return rows
    .map((row): Level => {
      const [price, size] = Array.isArray(row)
        ? row
        : [row.price ?? row.p ?? row.px, row.size ?? row.s ?? row.sz];
      return [dec(price).toFixed(), dec(size).mul(contract).toFixed()];
    })
    .sort((a, b) =>
      descending ? new D(b[0]).cmp(a[0]) : new D(a[0]).cmp(b[0]),
    )
    .slice(0, depth);
}
export function perp(mark: Value, index: Value, funding: Value) {
  const rate = new D(funding);
  if (!rate.isFinite() || rate.abs().gt(1)) throw Error();
  return {
    mark: dec(mark).toFixed(),
    index: dec(index).toFixed(),
    funding: rate.toFixed(),
  };
}
export function book(
  i: Instrument,
  depth: number,
  raw: { bids: unknown; asks: unknown },
  instrument: Rules,
  prices?: ReturnType<typeof perp>,
) {
  const bids = levels(raw.bids, true, instrument.contractSize, depth);
  const asks = levels(raw.asks, false, instrument.contractSize, depth);
  const bid = dec(bids[0][0]),
    ask = dec(asks[0][0]);
  if (ask.lte(bid) || (i.market === "perp") !== !!prices) throw Error();
  const spreadBps = ask.minus(bid).mul(20000).div(ask.plus(bid)).toFixed();
  if (instrument.maxPriceDecimals !== undefined)
    instrument.tickSize = hyperTick(ask, instrument.maxPriceDecimals).toFixed();
  return {
    ...i,
    bid: bid.toFixed(),
    ask: ask.toFixed(),
    spreadBps,
    bids,
    asks,
    rules: instrument,
    ...prices,
  };
}
export type Snapshot = ReturnType<typeof book>;
