export {
  exchanges,
  schemas,
  policySchema,
  type Policy,
  type Order,
  type Instrument,
  type Exchange,
  type Market,
} from "./schema.js";
export {
  evaluatePretradeRisk,
  type Decision,
  type RoundedOrder,
} from "./risk.js";
export { getMarketRiskSnapshot } from "./market.js";
export type { Snapshot, Rules, Level } from "./book.js";
import { Session } from "./session.js";
import type { Policy } from "./schema.js";
export function createDryRunSession(settings?: Partial<Policy>, dir?: string) {
  const session = new Session(settings, false, dir);
  return {
    call: session.call.bind(session),
    close: session.close.bind(session),
  };
}
