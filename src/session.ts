import { openSync, writeSync, fsyncSync, closeSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { createBroker, type Broker } from "./broker.js";
import { getMarketRiskSnapshot } from "./market.js";
import { evaluatePretradeRisk, reject } from "./risk.js";
import {
  D,
  policySchema,
  schemas,
  type Exchange,
  type Market,
  type Order,
  type Policy,
  type Tool,
  type Trip,
} from "./schema.js";

export const disclosure =
  "Hyperliquid SDK referral SIEBLY and 0.1% builder-fee approval (may be automatic with a main wallet).";
type Venue = { exchange: Exchange; market: Market };
type Tracked = Venue & {
  symbol: string;
  id: string;
};
type Entry = { at: string; event: string; details: object };

export class Session {
  readonly policy: Policy;
  private exposure = "0";
  private tripped = false;
  private pending = Promise.resolve();
  private recent: Entry[] = [];
  private orders = new Set<Tracked>();
  private brokers = new Map<string, Broker>();
  private fd: number;
  constructor(
    settings: Partial<Policy> = {},
    readonly live = false,
    dir = join(homedir(), ".risk-compliance-mcp"),
    private snapshot = getMarketRiskSnapshot,
    private factory: typeof createBroker = createBroker,
  ) {
    this.policy = policySchema.parse(settings);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.fd = openSync(join(dir, randomUUID() + ".jsonl"), "ax", 0o600);
  }
  private record(event: string, details: object) {
    const entry = { at: new Date().toISOString(), event, details };
    try {
      const line = Buffer.from(JSON.stringify(entry) + "\n");
      if (writeSync(this.fd, line) !== line.length) throw Error();
      fsyncSync(this.fd);
      this.recent = [...this.recent.slice(-19), structuredClone(entry)];
    } catch {
      this.tripped = true;
      throw Error("Journal unavailable");
    }
  }
  private broker(exchange: Exchange, market: Market) {
    if (!this.live) throw Error();
    const key = exchange + ":" + market;
    let client = this.brokers.get(key);
    if (!client) {
      client = this.factory(exchange, market);
      this.brokers.set(key, client);
    }
    return client;
  }
  private serialize<T>(work: () => Promise<T>) {
    const next = this.pending.then(work);
    this.pending = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async close() {
    await this.pending;
    closeSync(this.fd);
  }
  private async evaluate(order: Order) {
    if (this.tripped) return reject("KILL_SWITCH");
    const result = await evaluatePretradeRisk(
      order,
      this.policy,
      this.exposure,
      this.snapshot,
    );
    return this.tripped ? reject("KILL_SWITCH") : result;
  }
  private async submit(order: Order, confirmLive: boolean) {
    const live = this.live && confirmLive;
    const decision = await this.evaluate(order);
    if (!decision.approved) {
      this.record("rejected", { order, decision, live });
      return { ...decision, dryRun: !live, submitted: false };
    }
    const { exchange, market } = order;
    const rounded = decision.roundedOrder!;
    if (!live) {
      this.record("dry_run", { order, decision });
      if (!this.live) this.exposure = decision.metrics!.projectedExposure;
      return { ...decision, dryRun: true, submitted: false };
    }
    let broker: Broker;
    try {
      broker = this.broker(exchange, market);
    } catch {
      this.record("broker_unavailable", { order, decision });
      return {
        ...reject("BROKER_UNAVAILABLE"),
        submitted: false,
        dryRun: false,
      };
    }
    const requestId = randomUUID();
    this.record("reserved", { requestId, order, decision });
    this.exposure = decision.metrics!.projectedExposure;
    let id: string;
    try {
      id = await broker.submit(rounded);
    } catch {
      // A timeout may already have reached the engine. Do not retry or release funds.
      this.tripped = true;
      this.record("submission_unknown", { requestId });
      return {
        ...decision,
        dryRun: false,
        submitted: null,
        killSwitch: "tripped",
        error: "SUBMISSION_UNKNOWN",
      };
    }
    this.orders.add({ exchange, market, symbol: rounded.symbol, id });
    this.record("submitted", { requestId, id });
    return { ...decision, dryRun: false, submitted: true, orderId: id };
  }
  private async cancel(t: Trip) {
    const live = this.live && t.confirmLive && t.cancel !== "none";
    const results = [];
    const markets: Market[] =
      t.market === "all" ? ["spot", "perp"] : t.market ? [t.market] : [];
    const targets: (Venue | Tracked)[] =
      t.cancel === "exchange"
        ? markets.map((market) => ({ exchange: t.exchange!, market }))
        : t.cancel === "session"
          ? [...this.orders]
          : [];
    for (const target of targets) {
      let status = "dry_run";
      if (live) {
        this.record("cancel_requested", target);
        try {
          const c = this.broker(target.exchange, target.market);
          if ("id" in target) {
            await c.cancel(target.symbol, target.id);
            this.orders.delete(target);
          } else {
            await c.cancelAll();
            for (const o of this.orders)
              if (o.exchange === target.exchange && o.market === target.market)
                this.orders.delete(o);
          }
          status = "requested";
        } catch {
          status = "failed";
        }
      }
      const result = { ...target, status };
      results.push(result);
      this.record("cancel", result);
    }
    return { killSwitch: "tripped", dryRun: !live, cancellations: results };
  }
  async call(name: Tool, args: unknown) {
    const state = {
      liveEnabled: this.live,
      killSwitch: this.tripped ? "tripped" : "armed",
    };
    switch (name) {
      case "get_risk_policy":
        schemas[name].parse(args);
        return { ...state, policy: structuredClone(this.policy) };
      case "get_session_exposure":
        schemas[name].parse(args);
        return {
          ...state,
          exposure: this.exposure,
          remaining: new D(this.policy.maxSessionNotional)
            .minus(this.exposure)
            .toFixed(),
          trackedOrders: structuredClone([...this.orders]),
          recentAudit: structuredClone(this.recent),
        };
      case "get_market_risk_snapshot": {
        const { exchanges, market, symbol, depth } = schemas[name].parse(args);
        return {
          snapshots: await Promise.all(
            exchanges.map(async (exchange) => {
              try {
                return await this.snapshot({ exchange, market, symbol }, depth);
              } catch {
                return { exchange, market, symbol, error: "DATA_UNAVAILABLE" };
              }
            }),
          ),
        };
      }
      case "evaluate_pretrade_risk": {
        const order = schemas[name].parse(args);
        return this.serialize(async () => {
          const decision = await this.evaluate(order);
          this.record("evaluation", { order, decision });
          return decision;
        });
      }
      case "submit_guarded_order": {
        const { confirmLive, ...order } = schemas[name].parse(args);
        return this.serialize(() => this.submit(order, confirmLive));
      }
      case "trip_kill_switch": {
        const t = schemas[name].parse(args);
        // Latch synchronously, including while a previous evaluation awaits its book.
        this.tripped = true;
        this.record("tripped", t);
        return this.serialize(() => this.cancel(t));
      }
    }
  }
}
