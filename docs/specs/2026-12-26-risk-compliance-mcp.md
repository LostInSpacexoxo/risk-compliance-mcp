# Risk Compliance MCP v0.1.0

## Goal

Ship an ESM library and MCP server that checks proposed trades against public depth,
native instrument rules and session limits across ten Siebly SDKs.

## Decisions

- Use SDK REST methods for public and signed operations. Preserve native attribution.
- Default to stdio and dry runs. Bind optional Streamable HTTP to loopback.
  Live writes need both the CLI flag and per-call confirmation.
- Use Decimal strings for quantities and prices. Fail closed on missing rules or
  insufficient depth. Serialize writes, reserve exposure before submission, and
  append sanitized decisions to a per-session JSONL journal.
- Convert market intent to a price-bounded IOC limit at the last required level.
  Simulate cumulative exposure in dry-only sessions. Retain the reservation and
  latch on uncertain live outcomes. Use Coinbase Global for USDC perpetuals.
- Keep the kill switch latched until restart. Scope cancellation to tracked orders
  unless exchange-wide cancellation is explicitly selected for one or both markets.

## Acceptance and tests

Six strictly validated, annotated tools work on both transports. Exercise risk math,
limits, audit, shutdown and protocol errors offline. Verify signed order and cancel
requests using all real SDKs and local fixtures with ephemeral credentials. Provide
separate opt-in keyless live checks. Run typecheck, build, Prettier, tests and a
packed CLI and ESM installation check. Document configuration, fees and limitations.
