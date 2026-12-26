import { createServer } from "node:http";
import { once } from "node:events";
import { generateKeyPairSync, randomBytes } from "node:crypto";
export function credentials(exchange) {
  const random = () => randomBytes(32).toString("base64");
  const prefix = exchange.toUpperCase() + "_";
  return {
    [prefix + "API_KEY"]: randomBytes(20).toString("hex"),
    [prefix + "API_SECRET"]:
      exchange === "coinbase"
        ? generateKeyPairSync("ec", {
            namedCurve: "prime256v1",
          }).privateKey.export({ format: "pem", type: "sec1" })
        : random(),
    [prefix + "PASSPHRASE"]: random(),
    ...(exchange === "htx"
      ? { HTX_ACCOUNT_ID: randomBytes(3).readUIntBE(0, 3).toString() }
      : {}),
    [prefix + "PRIVATE_KEY"]: "0x" + randomBytes(32).toString("hex"),
  };
}
export async function fixture(handler) {
  const listener = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://127.0.0.1");
    const body = raw.startsWith("{")
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    const result = handler({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    });
    res.writeHead(result === undefined ? 400 : 200, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(result ?? {}));
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  return {
    port: String(listener.address().port),
    close: () => listener.close(),
  };
}
export const binanceBook = {
  bids: [["99.99", "3"]],
  asks: [
    ["100", "1"],
    ["100.01", "2"],
  ],
};
export function binanceFixture(req) {
  if (req.path.endsWith("/depth")) return binanceBook;
  if (req.path.endsWith("/exchangeInfo"))
    return {
      symbols: [
        {
          symbol: "BTCUSDT",
          status: "TRADING",
          filters: [
            { filterType: "PRICE_FILTER", tickSize: "0.01" },
            { filterType: "LOT_SIZE", stepSize: "0.001", minQty: "0.001" },
            { filterType: "NOTIONAL", minNotional: "5" },
          ],
        },
      ],
    };
  if (req.path.endsWith("/order")) return { orderId: 42 };
}
