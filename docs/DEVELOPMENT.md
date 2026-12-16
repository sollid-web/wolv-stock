# WOLV development guide

## Product and runtime boundaries

The manual product is a BSC mainnet tokenized-stock discovery and wallet-authorized trading flow. It compares Ondo/bStocks reference data with Binance USDT quotes. Quote availability is asset-, venue-, amount-, and liquidity-dependent.

The autonomous agent is a separate BSC testnet runtime: Kernel smart account, owner-configured policy, delegated signer, Chainlink and PancakeSwap market data, PostgreSQL schedules, and a persistent worker. It does not reuse the manual USDT quote or order path. See [ARCHITECTURE.md](./ARCHITECTURE.md).

## Local setup

Use the Node.js version compatible with the lockfile and deployment environment, plus pnpm:

```sh
pnpm install --frozen-lockfile
pnpm dev
```

The application is available at `http://localhost:3000`. See the root [.env.example](../.env.example) for supported settings. Binance API credentials are server-only; never expose them through `NEXT_PUBLIC_` variables or commit local environment files.

Useful project commands:

```sh
pnpm lint
pnpm exec tsc --noEmit
pnpm build
```

For test commands and environment requirements, see [TESTING.md](./TESTING.md).

## Manual-trading source and deployment boundary

The live product's original manual flow is mainnet-facing and user-authorized. However, the current checked-out `main` source blocks transaction creation/submission in `/api/swap`, `/api/approve-transaction`, `/api/order/submit`, and `/api/transaction/broadcast`. The quote path is distinct and can return a quote without proving a swap can be submitted or filled.

Do not assume the deployed site is built from the current checkout. Before changing the manual flow or describing its current execution capability, establish the deployed commit/build and reconcile it with these handlers. Do not treat a successful quote, simulation, historical transaction, or page response as proof that the current source can execute a trade.

## Autonomous worker

The worker is a separate long-running process:

```sh
pnpm agent:worker
```

It requires persistent PostgreSQL storage, the delegated signer key, BSC chain/RPC/bundler/router/hook configuration, and explicit execution gates. Follow [agent-worker-deployment.md](./agent-worker-deployment.md); do not put the delegated key in the web application's environment. Mainnet autonomous execution remains gated and is not equivalent to the manual trading product.
