# Running the pretend-money agents

The paper worker runs WOLV's three house agents. Every 15 minutes it reads live Binance quotes, asks the AI
for a view on each stock, applies each agent's limits, fills orders with pretend money and saves the result
with its reasons. It holds no wallet key and cannot send a transaction.

## Deploy

1. Create a service from this repository using `Dockerfile.agent-worker`.
2. Set the start command to `node --conditions=react-server --experimental-strip-types worker/paperWorker.ts`.
   The image's default command starts the testnet agent instead. Do not use `pnpm paper:worker` here: it may
   need to download pnpm at each start, and it can hide the stop signal the worker uses to finish cleanly.
3. Run **one** instance. A second one is safe, because the database lets only one worker claim each cycle,
   but it does no useful work.
4. Set the variables below. Do not copy them from the testnet agent's service: that one holds a wallet key,
   and this worker refuses to start if it finds one.

| Variable | Needed | Purpose |
|---|---|---|
| `WOLV_PAPER_AGENTS_ENABLED` | Yes | Must be exactly `true` |
| `WOLV_AGENT_DATABASE_URL` | Yes | PostgreSQL address. `WOLV_TRADING_DATABASE_URL` is used if this is empty |
| `BINANCE_API_KEY`, `BINANCE_SECRET_KEY` | Yes | Read the stock list and live quotes |
| `WOLV_AI_API_KEY` | Recommended | Without it, agents make no new buys but still sell at their loss limits |
| `WOLV_AI_BASE_URL`, `WOLV_AI_MODEL` | No | Choose another OpenAI-compatible provider or model |

`AGENT_PRIVATE_KEY` and `DEPLOYER_PRIVATE_KEY` must **not** be set. The worker does not read `.env.worker`.

Tables named `wolv_paper_*` are created on the first start. They do not touch the existing tables.

## Check that it works

The log shows `paper_worker_started`, then `paper_cycle_finished` within a few minutes. In the database:

```sql
SELECT to_timestamp(last_seen_at / 1000) FROM wolv_paper_heartbeats ORDER BY last_seen_at DESC LIMIT 1;
SELECT a.public_name, d.summary FROM wolv_paper_decisions d JOIN wolv_paper_agents a USING (agent_id)
ORDER BY d.decided_at DESC LIMIT 3;
```

The heartbeat should be under a minute old, and each agent should have one decision per 15 minutes.
`NO_DATA` means Binance prices were unavailable: nothing was traded and the next cycle tries again.
After downtime the worker runs only the current cycle and never catches up on missed ones.

## Switch it off

Set `WOLV_PAPER_AGENTS_ENABLED=false` and redeploy, or stop the service. Balances and history are kept.
