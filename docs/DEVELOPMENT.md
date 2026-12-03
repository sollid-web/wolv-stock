# WOLV Stock development guide

## Application architecture

WOLV Stock is a Next.js 16 / React 19 application with manual wallet-confirmed spot trading and a separate autonomous-agent runtime. The autonomous runtime is not the same execution path as the browser trading flow.

Canonical architecture: [ARCHITECTURE.md](./ARCHITECTURE.md). Testnet worker runbook: [agent-worker-deployment.md](./agent-worker-deployment.md). Consolidation and historical audit notes: [AUDIT.md](./AUDIT.md).

## Requirements

Use the package manager and Node.js version supported by the repository's lockfile and deployment environment. The package scripts expose the following workflows:

```sh
pnpm install
pnpm dev
pnpm lint
pnpm build
```

## Test commands

```sh
pnpm test:logic
pnpm test:hardening
pnpm test:responsive
pnpm test:provider
pnpm test:postgres
```

The PostgreSQL integration test is separate from the logic suite. It requires its dedicated test database configuration; do not point integration tests at a production database. The provider test exercises the real Binance provider and may require network/API credentials.

## Autonomous worker

The worker is a separate persistent process, launched with:

```sh
pnpm agent:worker
```

It requires the database, chain, bundler, router, policy-hook and delegated signer configuration documented in [agent-worker-deployment.md](./agent-worker-deployment.md). Do not place the delegated private key in the web application environment.

## Operational separation

- Browser trading uses connected-wallet approval/signing and transaction status handling.
- The autonomous agent uses an owner-authorized Kernel smart-account policy, a delegated signer, persistent schedules and a worker process.
- Autonomous execution is documented as BSC testnet (chain 97); mainnet autonomous execution remains disabled pending independent security review and remaining audit work.
