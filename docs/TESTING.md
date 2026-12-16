# WOLV testing guide

Run commands from the repository root.

## Automated checks

| Command | Scope and caveats |
|---|---|
| `pnpm test:logic` | Node logic tests; excludes PostgreSQL integration tests |
| `pnpm test:hardening` | Security and trade-boundary smoke checks |
| `pnpm test:responsive` | Production-build responsive smoke test; blocks quote, approval, and execution endpoints |
| `pnpm test:provider` | Real Binance provider check; requires network access and suitable API configuration |
| `pnpm test:postgres` | PostgreSQL integration tests; requires a dedicated disposable test database |
| `pnpm exec tsc --noEmit` | TypeScript check |
| `pnpm lint` | ESLint |
| `pnpm build` | Production build |

Never point integration tests at production storage. The PostgreSQL test requires a loopback URL and a database name containing `test` or `testing`; it refuses production-style URLs.

## Manual trading

The responsive smoke test does not connect a wallet, sign, broadcast, or prove a manual trade works. Current checked-out `main` returns HTTP 501 from the manual swap, approval, and RFQ submission handlers. A passing quote/provider test is not an end-to-end execution test. Verify the deployed build separately before making claims about the live mainnet flow.

Do not use production wallet keys or submit real transactions as part of routine tests. Any live-chain acceptance test requires an explicitly approved test plan and a funded test account.

## Autonomous agent

Agent tests and fork rehearsals must use the documented BSC testnet/local-fork setup. A worker heartbeat, schedule, simulation, or submitted UserOperation alone is not execution acceptance. The testnet acceptance criteria in [agent-worker-deployment.md](./agent-worker-deployment.md) require a confirmed transaction and verified outcome evidence.

Mainnet autonomous trading is separately gated and is not authorized by passing unit, integration, or testnet acceptance checks.
