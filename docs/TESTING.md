# WOLV Stock testing guide

## Available test scripts

Run from the repository root:

| Command | Purpose |
|---|---|
| `pnpm test:logic` | Node test suite for logic scripts, excluding PostgreSQL integration tests |
| `pnpm test:hardening` | Hardening smoke checks |
| `pnpm test:responsive` | Responsive UI smoke checks |
| `pnpm test:provider` | Real Binance provider test |
| `pnpm test:postgres` | PostgreSQL integration tests |

Also run:

```sh
pnpm lint
pnpm build
```

## Test environment boundaries

- Keep PostgreSQL integration tests on a dedicated non-production database.
- Provider tests may call a real upstream provider and require appropriate credentials/network access.
- Autonomous-agent tests and fork rehearsals should use the documented BSC testnet/local-fork setup.
- Do not use production owner keys, guardian keys or production database credentials in test environments.

## Autonomous execution acceptance

The autonomous path is documented for BSC testnet (chain ID 97). Its evidence model requires more than a successful transaction receipt: the worker verifies the hook's success event, token transfer evidence and account balance delta before persisting a confirmed outcome.

Mainnet autonomous execution is disabled by default and remains gated on independent security review and outstanding audit items. Testnet success must not be described as mainnet autonomous readiness.
