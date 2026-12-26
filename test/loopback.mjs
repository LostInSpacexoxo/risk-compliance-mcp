// Redirect the final HTTPS hop only. SDK URL construction, signing and
// serialization all run normally. Block any socket that escapes the fixture.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

for (const key of Object.keys(process.env))
  if (/_proxy$/i.test(key)) delete process.env[key];
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (
    options.host !== "127.0.0.1" ||
    String(options.port) !== process.env.FIXTURE_PORT
  )
    throw Error("Non-fixture socket blocked");
  return connect.apply(this, args);
};
https.request = (opts, cb) =>
  http.request(
    {
      ...opts,
      headers: { ...opts.headers, host: opts.hostname },
      protocol: "http:",
      hostname: "127.0.0.1",
      host: "127.0.0.1",
      port: Number(process.env.FIXTURE_PORT),
      agent: false,
    },
    cb,
  );
syncBuiltinESMExports();
