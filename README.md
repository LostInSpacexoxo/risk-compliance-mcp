# risk-compliance-mcp · 0.1.0

Check a proposed spot or perpetual order against public depth, native trading rules and a process-wide exposure budget. Run as an MCP server over stdio or Streamable HTTP, or import the TypeScript ESM library.

> **Hyperliquid disclosure** — `@siebly/hyperliquid-api` uses referral code **SIEBLY** and requests **0.1% builder-fee approval**. The SDK may submit a referral on a trading action, including cancellation, and automatically sign the approval with a main wallet on order submission. An API wallet cannot grant the approval. Review these effects before enabling live writes. The server preserves SDK attribution and includes this notice in live mode.

**Dry run is the default.** Public reads and simulations need no credentials. A real submission or cancellation requires both the server's `--live` flag and `confirmLive: true` on that call. Tripping the local switch always takes effect.

## Install and run

Use Node.js 22.14 or newer and npm.

```sh
npx -y github:LostInSpacexoxo/risk-compliance-mcp --help
npm install github:LostInSpacexoxo/risk-compliance-mcp
npx risk-compliance-mcp
# Or start a local Streamable HTTP endpoint
npx risk-compliance-mcp --http --port 3000
```

From a clone, run `npm ci`, `npm run build`, then `node dist/cli.js`. The GitHub install uses `prepare` to compile TypeScript. The npm registry manifest is in [server.json](server.json). The examples work from GitHub without requiring an npm release.

Stdio reserves stdout for MCP. HTTP accepts MCP POST requests at `http://127.0.0.1:3000/mcp`, rejects browser origins and uses stateless transports. All clients connected to one process share its risk state. Local processes can reach the HTTP port without authentication. Use a trusted host and keep it off public networks. SIGINT and SIGTERM close the transport and journal.

## MCP configuration

### Claude Code

```sh
claude mcp add --transport stdio risk-compliance -- npx -y github:LostInSpacexoxo/risk-compliance-mcp
```

### Claude Desktop and Cursor

Merge this entry into Claude Desktop's `claude_desktop_config.json` or Cursor's `.cursor/mcp.json`. Claude Code also accepts the same project configuration in `.mcp.json`.

```json
{
  "mcpServers": {
    "risk-compliance": {
      "command": "npx",
      "args": ["-y", "github:LostInSpacexoxo/risk-compliance-mcp"]
    }
  }
}
```

### Codex

Add this table to `~/.codex/config.toml`.

```toml
[mcp_servers.risk-compliance]
command = "npx"
args = ["-y", "github:LostInSpacexoxo/risk-compliance-mcp"]
```

## Tools

| Tool                       | Effect      | Inputs and result                                                                                                                                                                                                                                                                          |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_market_risk_snapshot` | Read        | `exchanges` array, `market`, `symbol`, optional `depth` 1–50 (default 20). Returns each venue's bid, ask, midpoint spread in bps, sorted price and base-size levels, and instrument rules. Perpetuals include mark, index and native funding. Unavailable venues return individual errors. |
| `evaluate_pretrade_risk`   | Read        | Order fields below. Returns approval, rounded parameters, computed metrics and structured rejection reasons. Records the decision without reserving exposure.                                                                                                                              |
| `get_risk_policy`          | Read        | `{}` returns caps, allowlists, live mode and switch state.                                                                                                                                                                                                                                 |
| `get_session_exposure`     | Read        | `{}` returns cumulative and remaining exposure, tracked orders, switch state and up to 20 recent audit entries.                                                                                                                                                                            |
| `submit_guarded_order`     | Destructive | Order fields plus optional `confirmLive`. Rechecks the book and policy, then simulates or submits. Check `submitted` as well as `approved`.                                                                                                                                                |
| `trip_kill_switch`         | Destructive | `{}` latches the switch. Optional `cancel` is `none` (default), `session` or `exchange`. The last requires `exchange` and `market` (`spot`, `perp` or `all`). Optional `confirmLive` controls real cancellation.                                                                           |

An order needs `exchange`, `market` (`spot` or `perp`), `symbol`, `side` (`buy` or `sell`), `orderType` (`limit` or `market`), and exactly one of `size` in base units or `notional` in quote units. Only limit orders take `limitPrice`, which is required for them. Use positive decimal strings with up to 16 integer and 20 fractional digits. Extra fields are rejected.

### Example from the offline MCP test

After initialization, this JSON-RPC call uses the Binance spot loopback fixture. The sample prices are synthetic.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "tools/call",
  "params": {
    "name": "evaluate_pretrade_risk",
    "arguments": {
      "exchange": "binance",
      "market": "spot",
      "symbol": "BTC",
      "side": "buy",
      "orderType": "limit",
      "size": "0.1014",
      "limitPrice": "99.999"
    }
  }
}
```

The built server returned the following `result.structuredContent`. It also supplies the same JSON as text.

```json
{
  "approved": true,
  "reasons": [],
  "roundedOrder": {
    "symbol": "BTCUSDT",
    "side": "buy",
    "size": "0.101",
    "nativeSize": "0.101",
    "limitPrice": "99.99",
    "timeInForce": "GTC"
  },
  "metrics": {
    "spreadBps": "1.00005000250012500625031251562578128906445322266113305665283264163208160408020401020051002",
    "slippageBps": "0",
    "vwap": "100",
    "notional": "10.09899",
    "projectedExposure": "10.09899",
    "estimatedNotional": "10.1"
  }
}
```

Here the buy limit would rest below the ask. The depth estimate models taking liquidity immediately. The reserved amount uses the rounded limit.

### Live keyless MCP verification (stdio and Streamable HTTP)

Observed against live public exchange endpoints with zero API keys (`RISK_COMPLIANCE_MCP_LIVE_DATA=1 npm run test:live` passed all 10 exchanges over both stdio and Streamable HTTP):

- `get_market_risk_snapshot` (`["binance","bybit","okx","hyperliquid"]`, `perp`, `BTC`, `depth: 5`):
  - `binance` `BTCUSDT` bid `50022.9` / ask `50023` (`0.0200 bps`, tick `0.1`, minSize `0.001`)
  - `bybit` `BTCUSDT` bid `50029.7` / ask `50029.8` (`0.0200 bps`, tick `0.1`, minSize `0.001`)
  - `okx` `BTC-USDT-SWAP` bid `50025.2` / ask `50025.3` (`0.0200 bps`, tick `0.1`, minSize `0.01`)
  - `hyperliquid` `BTC` bid `50026` / ask `50027` (`0.1999 bps`, tick `1`, minSize `0.00001`)
- `evaluate_pretrade_risk` (`bybit`, `perp`, `BTC`, buy market `$50`): `{"approved":false,"reasons":[{"code":"BELOW_MIN_SIZE"}]}`
- `submit_guarded_order` (`okx`, `spot`, `ETH`, buy market `$25`, default dry-run): `{"approved":true,"roundedOrder":{"symbol":"ETH-USDT","side":"buy","size":"0.015717","limitPrice":"1590.63","timeInForce":"IOC"},"dryRun":true,"submitted":false}`
- `trip_kill_switch` (`{"cancel":"none"}`) followed by `evaluate_pretrade_risk`: `{"approved":false,"reasons":[{"code":"KILL_SWITCH"}]}`

## Policy and accounting

Set `RISK_COMPLIANCE_MCP_POLICY` to a local JSON file path. Omitted properties take these defaults. Invalid files prevent startup. Policy changes require a restart.

```json
{
  "maxOrderNotional": "100",
  "maxSessionNotional": "500",
  "maxSpreadBps": "20",
  "maxSlippageBps": "25",
  "allowedExchanges": [
    "gateio",
    "kucoin",
    "coinbase",
    "hyperliquid",
    "kraken",
    "htx",
    "binance",
    "bybit",
    "okx",
    "bitget"
  ],
  "allowedSymbols": ["BTC", "ETH"]
}
```

- `BTC` and `ETH` select the venue defaults below. A native symbol also matches the corresponding resolved allowlist entry. Other instruments require explicit native allowlisting. Limit the list to comparable quote currencies. The default budget treats USD, USDC and USDT at parity without FX conversion.
- The gate uses decimal.js with 90 significant digits. It rounds buy limits down and sell limits up to a tick, sizes down to a lot, and rejects below-minimum trades. `lotSize` and `minSize` are native units. Multiply by `contractSize` for base units. A zero minimum notional means no separate quote floor from the instrument adapter. Hyperliquid's [price precision](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/tick-and-lot-size) depends on price, so the gate recomputes it at the proposed limit.
- Each check walks up to 50 levels of opposite-side depth. Slippage is the absolute VWAP move from the best opposing price in basis points. Missing data, a crossed book, inadequate depth or excessive spread or slippage block execution. A venue may return fewer levels. Funding periods vary by venue.
- A market order becomes an immediate-or-cancel limit at the last required level. It can partially fill or expire. Limit orders use GTC. Buy exposure uses the rounded limit, sell exposure uses the greater of that limit and best bid. Favorable sell fills can exceed the estimate. Fees, leverage, existing positions and fills elsewhere are outside this gross pre-trade budget.
- Dry-only sessions accumulate simulated submissions. In live-enabled sessions only confirmed submissions reserve exposure. Cancellation never restores the budget. A failed or ambiguous SDK submission retains the reservation and trips the switch. Reconcile directly with the venue before retrying or restarting.
- Each process creates an exclusive, owner-only JSONL journal in `~/.risk-compliance-mcp` or `RISK_COMPLIANCE_MCP_AUDIT_DIR`. Entries use one append per record followed by a disk sync. A journal failure latches the gate. Restarting starts a **new session** with zero exposure, no tracked orders and an armed switch. Prior journals remain on disk.

### Emergency stop

Call `trip_kill_switch` with `{"cancel":"session"}` to block new submissions and preview cancellations. Add `"confirmLive":true` on a live-enabled server to request cancellation. Tracked IDs may already have filled or expired. Review each reported status and reconcile with the exchange. A trip cannot recall an in-flight submission.

**Exchange-wide cancellation can affect orders placed by other clients.** For example, `{"cancel":"exchange","exchange":"binance","market":"all"}` previews the spot and USD-M scopes. The preview makes no private calls. Live cancellation uses SDK bulk methods or repeated open-order listing and individual cancellation, with a 100-page bound. Coverage follows the account, market and settlement family exposed by that SDK. Conditional orders, specialized products and separate subaccounts can require additional action. A request acknowledgement does not guarantee cancellation.

## Exchanges and live credentials

This project uses the Siebly SDKs because they make request signing, reconnects and TypeScript types easy to use. Public and private requests use SDK methods directly, including their broker, channel and referral settings.

| Exchange ID   | SDK                                                                                                                                      | BTC spot / perpetual defaults                                                                                                                    | Credential prefix |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `gateio`      | [gateio-api](https://www.npmjs.com/package/gateio-api) · [GitHub](https://github.com/sieblyio/gateio-api)                                | BTC_USDT / BTC_USDT (USDT settlement)                                                                                                            | GATEIO            |
| `kucoin`      | [kucoin-api](https://www.npmjs.com/package/kucoin-api) · [GitHub](https://github.com/sieblyio/kucoin-api)                                | BTC-USDT / XBTUSDTM                                                                                                                              | KUCOIN            |
| `coinbase`    | [coinbase-api](https://www.npmjs.com/package/coinbase-api) · [GitHub](https://github.com/sieblyio/coinbase-api)                          | BTC-USD / BTC_USDC-PERPETUAL ([Global Derivatives](https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/guides/derivatives/technical)) | COINBASE          |
| `hyperliquid` | [@siebly/hyperliquid-api](https://www.npmjs.com/package/@siebly/hyperliquid-api) · [GitHub](https://github.com/sieblyio/hyperliquid-api) | UBTC/USDC via spot metadata / BTC                                                                                                                | HYPERLIQUID       |
| `kraken`      | [@siebly/kraken-api](https://www.npmjs.com/package/@siebly/kraken-api) · [GitHub](https://github.com/sieblyio/kraken-api)                | XBTUSD / PF_XBTUSD                                                                                                                               | KRAKEN            |
| `htx`         | [@siebly/htx-api](https://www.npmjs.com/package/@siebly/htx-api) · [GitHub](https://github.com/sieblyio/htx-api)                         | btcusdt / BTC-USDT                                                                                                                               | HTX               |
| `binance`     | [binance](https://www.npmjs.com/package/binance) · [GitHub](https://github.com/sieblyio/binance)                                         | BTCUSDT / BTCUSDT (USD-M)                                                                                                                        | BINANCE           |
| `bybit`       | [bybit-api](https://www.npmjs.com/package/bybit-api) · [GitHub](https://github.com/sieblyio/bybit-api)                                   | BTCUSDT / BTCUSDT (linear USDT)                                                                                                                  | BYBIT             |
| `okx`         | [okx-api](https://www.npmjs.com/package/okx-api) · [GitHub](https://github.com/sieblyio/okx-api)                                         | BTC-USDT / BTC-USDT-SWAP                                                                                                                         | OKX               |
| `bitget`      | [bitget-api](https://www.npmjs.com/package/bitget-api) · [GitHub](https://github.com/sieblyio/bitget-api)                                | BTCUSDT / BTCUSDT (USDT futures)                                                                                                                 | BITGET            |

For confirmed writes only, supply `<PREFIX>_API_KEY` and `<PREFIX>_API_SECRET` in the server process environment. Never pass credentials through MCP, CLI arguments, policy files or chat.

- KuCoin, OKX and Bitget additionally use `<PREFIX>_PASSPHRASE`. HTX spot needs `HTX_ACCOUNT_ID`.
- Coinbase uses the CDP key name and signing key. Kraken expects the credential pair for the selected account type. Use separate processes if spot and derivatives credentials differ.
- Hyperliquid uses `HYPERLIQUID_PRIVATE_KEY` instead of the pair. Set `HYPERLIQUID_ACCOUNT_ADDRESS` for an API wallet where applicable. Review the fee disclosure above.
- Check account mode before enabling perpetuals. The adapters target linear contracts, use cross mode where explicitly selected, and use 1× where they specify leverage. HTX perpetual orders use opening offset. The gate does not change account settings or implement reduce-only exits.

## ESM library

```js
import { createDryRunSession } from "risk-compliance-mcp";

const session = createDryRunSession({ maxOrderNotional: "50" });
try {
  const decision = await session.call("evaluate_pretrade_risk", {
    exchange: "kraken",
    market: "spot",
    symbol: "BTC",
    side: "buy",
    orderType: "market",
    notional: "25",
  });
  console.log(decision);
} finally {
  await session.close();
}
```

The library also exports `getMarketRiskSnapshot(instrument, depth)`, `evaluatePretradeRisk(order, policy, exposure)`, schemas, exchange IDs and TypeScript types. Standalone reads have no session journal. Use a session for cumulative limits and cancellation state.

## Verification

```sh
npm run typecheck
npm run build
npm run lint
npm test
npm run verify:package
```

Offline tests use ephemeral signing material and local HTTP fixtures, including both MCP transports and all ten real SDKs. Package verification installs a temporary tarball with `--ignore-scripts`. The separate `RISK_COMPLIANCE_MCP_LIVE_DATA=1 npm run test:live` check contacts public exchanges over both transports with no keys or live writes. Without the opt-in it exits 2.

[MIT license](LICENSE)
