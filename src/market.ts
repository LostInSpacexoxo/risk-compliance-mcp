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
import { book, unit, rules, perp, type Snapshot } from "./book.js";
import { D, native, schemas, type Instrument } from "./schema.js";

export async function getMarketRiskSnapshot(
  input: Instrument,
  depth = 20,
): Promise<Snapshot> {
  schemas.get_market_risk_snapshot.parse({
    exchanges: [input.exchange],
    market: input.market,
    symbol: input.symbol,
    depth,
  });
  const i = {
    exchange: input.exchange,
    market: input.market,
    symbol: native(input),
  };
  try {
    return await read(i, depth);
  } catch {
    throw Error("Market data unavailable");
  }
}
async function read(i: Instrument, depth: number): Promise<Snapshot> {
  const { exchange, symbol, market } = i;
  const swap = market === "perp";
  switch (exchange) {
    case "binance": {
      const futures = new USDMClient();
      const client = swap ? futures : new MainClient();
      const [b, info, t] = await Promise.all([
        client.getOrderBook({ symbol, limit: 50 }),
        swap
          ? futures.getExchangeInfo()
          : new MainClient().getExchangeInfo({ symbol }),
        swap ? futures.getMarkPrice({ symbol }) : undefined,
      ]);
      const meta = info.symbols.find((s) => s.symbol === symbol);
      if (
        !meta ||
        meta.status !== "TRADING" ||
        (swap &&
          (!("contractType" in meta) || meta.contractType !== "PERPETUAL"))
      )
        throw Error();
      const filters: Array<{
        filterType: string;
        tickSize?: string | number;
        stepSize?: string | number;
        minQty?: string | number;
        minNotional?: string | number;
        notional?: string | number;
      }> = meta.filters;
      const lot = filters.find((f) => f.filterType === "LOT_SIZE")!;
      const min = filters.find((f) =>
        ["MIN_NOTIONAL", "NOTIONAL"].includes(f.filterType),
      )!;
      return book(
        i,
        depth,
        b,
        rules(
          filters.find((f) => f.filterType === "PRICE_FILTER")!.tickSize,
          lot.stepSize,
          lot.minQty,
          min.minNotional ?? min.notional,
        ),
        t && perp(t.markPrice, t.indexPrice, t.lastFundingRate),
      );
    }
    case "bybit": {
      const client = new RestClientV5();
      const category = swap ? "linear" : "spot";
      const [b, m, t] = await Promise.all([
        client.getOrderbook({ category, symbol, limit: 50 }),
        client.getInstrumentsInfo({ category, symbol }),
        swap ? client.getTickers({ category: "linear", symbol }) : undefined,
      ]);
      const meta = m.result.list[0],
        tick = t?.result.list[0];
      if (meta.symbol !== symbol || meta.status !== "Trading") throw Error();
      const lot = meta.lotSizeFilter;
      return book(
        i,
        depth,
        { bids: b.result.b, asks: b.result.a },
        rules(
          meta.priceFilter.tickSize,
          "qtyStep" in lot ? lot.qtyStep : lot.basePrecision,
          lot.minOrderQty,
          "minOrderAmt" in lot ? lot.minOrderAmt : lot.minNotionalValue,
        ),
        tick && perp(tick.markPrice, tick.indexPrice, tick.fundingRate),
      );
    }
    case "bitget": {
      const c = new RestClientV2();
      if (!swap) {
        const [b, m] = await Promise.all([
          c.getSpotOrderBookDepth({ symbol, limit: "50", type: "step0" }),
          c.getSpotSymbolInfo({ symbol }),
        ]);
        const s = m.data.find((s) => s.symbol === symbol)!;
        return book(
          i,
          depth,
          b.data,
          rules(
            unit(s.pricePrecision),
            unit(s.quantityPrecision),
            s.minTradeAmount,
            s.minTradeUSDT,
          ),
        );
      }
      const params = { symbol, productType: "USDT-FUTURES" } as const;
      const [b, m, t] = await Promise.all([
        c.getFuturesMergeDepth({ ...params, limit: "50", precision: "scale0" }),
        c.getFuturesContractConfig(params),
        c.getFuturesTicker(params),
      ]);
      const s = m.data.find((s) => s.symbol === symbol)!,
        tick = t.data[0];
      return book(
        i,
        depth,
        b.data,
        rules(
          unit(s.pricePlace).mul(s.priceEndStep),
          s.sizeMultiplier,
          s.minTradeNum,
          s.minTradeUSDT,
        ),
        perp(tick.markPrice, tick.indexPrice, tick.fundingRate),
      );
    }
    case "okx": {
      const c = new OKX();
      const params = {
        instId: symbol,
        instType: swap ? ("SWAP" as const) : ("SPOT" as const),
      };
      const [b, m, p] = await Promise.all([
        c.getOrderBook({ instId: symbol, sz: "50" }),
        c.getInstruments(params),
        swap
          ? Promise.all([
              c.getMarkPrice(params),
              c.getIndexTickers({ instId: symbol.replace(/-SWAP$/, "") }),
              c.getFundingRate({ instId: symbol }),
            ])
          : undefined,
      ]);
      const s = m.find((s) => s.instId === symbol)!;
      if (swap && s.ctType !== "linear") throw Error();
      return book(
        i,
        depth,
        b[0],
        rules(s.tickSz, s.lotSz, s.minSz, "0", swap ? s.ctVal : "1"),
        p && perp(p[0][0].markPx, p[1][0].idxPx, p[2][0].fundingRate),
      );
    }
    case "gateio": {
      const c = new Gate();
      if (!swap) {
        const arg = { currency_pair: symbol };
        const [b, s] = await Promise.all([
          c.getSpotOrderBook({ ...arg, limit: 50 }),
          c.getSpotCurrencyPair(arg),
        ]);
        return book(
          i,
          depth,
          b,
          rules(
            unit(s.precision),
            unit(s.amount_precision),
            s.min_base_amount ?? "0",
            s.min_quote_amount,
          ),
        );
      }
      const arg = { settle: "usdt", contract: symbol } as const;
      const [b, s] = await Promise.all([
        c.getFuturesOrderBook({ ...arg, limit: 50 }),
        c.getFuturesContract(arg),
      ]);
      return book(
        i,
        depth,
        b,
        rules(
          s.order_price_round,
          s.enable_decimal ? s.order_size_min : 1,
          s.order_size_min,
          0,
          s.quanto_multiplier,
        ),
        perp(s.mark_price!, s.index_price!, s.funding_rate!),
      );
    }
    case "kucoin": {
      if (!swap) {
        const c = new Kucoin.SpotClient();
        const [b, { data: s }] = await Promise.all([
          c.getOrderBookLevel100({ symbol }),
          c.getSymbol({ symbol }),
        ]);
        return book(
          i,
          depth,
          b.data,
          rules(s.priceIncrement, s.baseIncrement, s.baseMinSize, s.minFunds),
        );
      }
      const c = new Kucoin.FuturesClient();
      const [b, { data: s }] = await Promise.all([
        c.getPartOrderBookLevel2Depth100({ symbol }),
        c.getSymbol({ symbol }),
      ]);
      if (s.expireDate || s.quoteCurrency !== "USDT") throw Error();
      return book(
        i,
        depth,
        b.data,
        rules(s.tickSize, s.lotSize, s.lotSize, 0, s.multiplier),
        perp(s.markPrice, s.indexPrice, s.fundingFeeRate),
      );
    }
    case "htx": {
      if (!swap) {
        const c = new HTX.SpotClient();
        const [b, m] = await Promise.all([
          c.getMarketDepth({ symbol, type: "step0" }),
          c.getMarketSymbolsSettings({ symbols: symbol }),
        ]);
        const s = m.data.find((s) => s.symbol === symbol)!;
        return book(
          i,
          depth,
          b.tick,
          rules(unit(s.pp), unit(s.ap), s.lominoa ?? s.minoa ?? 0, s.minov),
        );
      }
      const c = new HTX.FuturesClient(),
        arg = { contract_code: symbol };
      const [b, m, mark, index, f] = await Promise.all([
        c.getLinearSwapMarketDepth({ ...arg, type: "step0" }),
        c.getLinearSwapContractInfo(arg),
        c.getLinearSwapMarkKlines({ ...arg, period: "1min", size: 1 }),
        c.getLinearSwapIndexPrice(arg),
        c.getLinearSwapFundingRate(arg),
      ]);
      const s = m.data.find((s) => s.contract_code === symbol)!;
      return book(
        i,
        depth,
        b.tick,
        rules(s.price_tick, 1, 1, 0, s.contract_size),
        perp(
          mark.data[0].close,
          index.data[0].index_price,
          f.data.funding_rate,
        ),
      );
    }
    case "kraken": {
      if (!swap) {
        const c = new Kraken.SpotClient(),
          arg = { pair: symbol };
        const [b, m] = await Promise.all([
          c.getOrderBook({ ...arg, count: 50 }),
          c.getAssetPairs(arg),
        ]);
        const s = Object.values(m.result)[0];
        return book(
          i,
          depth,
          Object.values(b.result)[0],
          rules(
            s.tick_size ?? unit(s.pair_decimals),
            unit(s.lot_decimals),
            s.ordermin,
            s.costmin ?? 0,
          ),
        );
      }
      const c = new Kraken.DerivativesClient();
      const [b, m, { ticker: t }] = await Promise.all([
        c.getOrderbook({ symbol }),
        c.getInstruments(),
        c.getTicker({ symbol }),
      ]);
      const s = m.instruments.find((s) => s.symbol === symbol)!;
      if (!symbol.startsWith("PF_") || t.tag !== "perpetual") throw Error();
      const lot = unit(s.contractValueTradePrecision);
      return book(
        i,
        depth,
        b.orderBook,
        rules(s.tickSize, lot, lot, 0),
        perp(
          t.markPrice,
          t.indexPrice,
          t.relativeFundingRate ?? t.fundingRate!,
        ),
      );
    }
    case "coinbase": {
      if (swap) {
        const c = new CBAdvancedTradeGlobalClient();
        const params = { instrument_name: symbol };
        const [b, s] = await Promise.all([
          c.getOrderBook({ ...params, depth: 50 }),
          c.getInstrument(params),
        ]);
        if (
          !s.is_active ||
          s.settlement_period !== "perpetual" ||
          !symbol.endsWith("_USDC-PERPETUAL")
        )
          throw Error();
        return book(
          i,
          depth,
          b,
          rules(
            s.tick_size,
            s.qty_tick_size ?? s.lot_size ?? s.min_trade_amount,
            s.min_trade_amount,
            0,
          ),
          perp(b.mark_price, b.index_price, b.current_funding ?? b.funding_8h!),
        );
      }
      const c = new CBAdvancedTradeClient(),
        arg = { product_id: symbol };
      const [b, s] = await Promise.all([
        c.getPublicProductBook({ ...arg, limit: 50 }),
        c.getPublicProduct(arg),
      ]);
      if (s.product_type !== "SPOT" || s.trading_disabled) throw Error();
      return book(
        i,
        depth,
        b.pricebook,
        rules(
          s.price_increment || s.quote_increment,
          s.base_increment,
          s.base_min_size,
          s.quote_min_size,
        ),
      );
    }
    case "hyperliquid": {
      const c = new Hyper();
      let places: number,
        coin = symbol,
        prices;
      if (swap) {
        const [meta, contexts] = await c.getPerpAssetContexts();
        const index = meta.universe.findIndex(
          (a) => a.name === symbol && !a.isDelisted,
        );
        places = meta.universe[index].szDecimals;
        const t = contexts[index];
        prices = perp(t.markPx, t.oraclePx, t.funding);
      } else {
        const m = await c.getSpotMetadata();
        const tokens = new Map(m.tokens.map((t) => [t.index, t]));
        const pair = m.universe.find(
          (p) =>
            p.name === symbol ||
            p.tokens.map((index) => tokens.get(index)!.name).join("/") ===
              symbol,
        )!;
        places = tokens.get(pair.tokens[0])!.szDecimals;
        coin = pair.name;
      }
      const { levels } = await c.getOrderBook({ coin });
      const lot = unit(places);
      return book(
        { ...i, symbol: coin },
        depth,
        { bids: levels[0], asks: levels[1] },
        {
          ...rules(1, lot, lot, 10),
          maxPriceDecimals: new D(swap ? 6 : 8).minus(places).toNumber(),
        },
        prices,
      );
    }
  }
}
