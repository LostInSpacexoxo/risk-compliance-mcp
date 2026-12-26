import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const cwd = mkdtempSync(join(tmpdir(), "risk-package-"));
try {
  const [packed] = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", cwd],
      { encoding: "utf8" },
    ),
  );
  for (const expected of [
    "dist/index.d.ts",
    "dist/cli.js",
    "dist/index.js",
    "LICENSE",
    "README.md",
    "server.json",
  ])
    assert.ok(
      packed.files.some((f) => f.path === expected),
      expected,
    );
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      cwd,
      "--ignore-scripts",
      "--no-fund",
      "--no-audit",
      join(cwd, packed.filename),
    ],
    { cwd, stdio: "inherit" },
  );
  const help = execFileSync(
    join(cwd, "node_modules", ".bin", "risk-compliance-mcp"),
    ["--help"],
    { cwd, encoding: "utf8" },
  );
  assert.match(help, /--http.*--port.*--live/);
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import assert from 'node:assert/strict'
import {createDryRunSession,getMarketRiskSnapshot,evaluatePretradeRisk,exchanges,schemas} from 'risk-compliance-mcp'
assert.equal(exchanges.length,10)
assert.equal(Object.keys(schemas).length,6)
assert.equal(typeof getMarketRiskSnapshot,'function')
assert.equal(typeof evaluatePretradeRisk,'function')
const session=createDryRunSession({},'.')
assert.equal((await session.call('get_risk_policy',{})).liveEnabled,false)
await session.close()
`,
    ],
    { cwd, stdio: "inherit" },
  );
  console.log("Packed CLI and ESM library verified");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
