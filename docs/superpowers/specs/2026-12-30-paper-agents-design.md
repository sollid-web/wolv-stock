# Paper agents: one autonomous system across the whole site

Status: approved by the owner on 30 Dec 2026, then amended the same day with measured data (marked *Amended*). Nothing here is built yet.

## Intent

WOLV feels like two products under one domain: a tokenized-stock site, and an agent that trades test ETH on testnet. The owner wants one deeply integrated, agentic product where people run agents that act by themselves.

The owner chose **pretend money first**: agents trade real tokenized stocks at live prices with a pretend balance.

## Goals

1. Agents buy and sell with nobody at the screen.
2. Every main page shows what agents think and do, from one shared record.
3. A visitor can start an agent in under a minute, with no deposit.
4. Results are honest: real quotes, real costs, losses shown as clearly as gains.
5. The Act step can later be pointed at a smart account without rewriting the other steps.

## Non-goals

- Real money, mainnet agent trading, or any change to the mainnet flags.
- New smart contracts.
- Free-text instructions to agents, custom strategies, copying other agents, leaderboard prizes.
- Changing how manual trading works.

## This has failed if

- A pretend result can be mistaken for real money.
- An agent's result uses a price that nobody could have traded at.
- Opening sign-in to the public gives anyone control over the existing on-chain agent.

## What exists today

| Part | Finding |
|---|---|
| Stock data | About 488 tokens over 448 tickers, from two issuers (`ondo`, `bstock`). |
| Buy and sell quotes | Both directions work (checked 30 Dec 2026, 100 USDT). Buying and selling straight back returned 99.93 (TSLA), 99.97 (SPY) and 99.97 (NVDA) on `bstock`, and 95.55 (NVDA) on `ondo`. TSLA and SPY on `ondo` returned no liquidity. |
| Existing scanner (`services/agentOrchestrator.ts`) | Only looks for price gaps between issuers. Its Binance adapter supplies no price observations, so it can never find one. Its permission lasts 30 minutes at most. Not suitable as the engine. |
| Sign-in | Limited to a wallet allowlist, 15-minute sessions. The same session controls the global agent stop. |
| Worker | Needs the agent's private key and testnet config at startup. `lib/binance.ts` depends on Next.js and cannot be loaded by it. |

## Approaches

**First market: pretend money, or real money.** The owner picked pretend money. Real money needs a new limits contract and an independent review before anyone sees anything.

**How the AI thinks** (builder's call, for the owner to check):

- **A. One AI call per agent per cycle.** Most personal. Cost grows with every user, and two similar agents can contradict each other.
- **B. One shared AI view per style, applied by each agent under its own limits.** *Chosen.* Cost is fixed however many people join. The same view can be shown on Markets and stock pages to visitors who have no agent. Trade-off: no personal instructions in this version.
- **C. Fixed rules, no AI.** Cheapest and most predictable, but not what was asked for.

## How it works

A new worker runs this cycle every 15 minutes:

1. **Watch.** Take one snapshot of the tradable list: price, reference price, 24-hour and 7-day change, issuer gap, market status, and a live buy and sell quote.
2. **Think.** For each of three styles, one AI call returns a view on each stock: `BUY`, `SELL` or `WAIT`, a confidence from 1 to 5, a reason of up to 200 characters, and the snapshot facts it used.
3. **Check limits.** For each active agent, fixed code turns the views into at most one buy, plus any sells. It can refuse or shrink an order, never enlarge one.
4. **Act.** Request a fresh quote for the exact order and fill it in the pretend account.
5. **Verify.** Update cash, holdings, and profit and loss. Save the decision and its reason, including decisions to do nothing.

### Tradable list

- Up to 20 stock tokens that are spot-eligible and lose no more than 1% when 100 USDT is bought and sold straight back.
- *Amended:* ranked by lowest trading cost, not volume. Only 1 of the top 45 by volume passed. 35 of 40 `bstock` tokens passed; 0 of 96 sampled `ondo` tokens did (30 Dec, US pre-market).
- *Amended:* each cycle tests 40 candidates, so all 480 or so are retested about every 3 hours. A listed token stays while it keeps passing.
- *Amended:* leveraged funds are excluded by ticker as well as by name, because TQQQ passes the site's name filter.
- One issuer per ticker: the cheaper one to trade in and out of.
- A held stock that drops off the list can still be sold.

### Styles

| Style | Looks for |
|---|---|
| Dip buyer | Good falls that are not collapses |
| Trend follower | Steady strength over a day and a week |
| Gap finder | Token price below its reference price |

*Amended:* Binance price history for these tokens is patchy (newest point 1 to 27 days old), so 24-hour and 7-day changes come from our own snapshots. Dip buyer and Trend follower cannot buy until 24 hours of snapshots exist. Gap finder can act at once.

### Limits

| Rule | Careful | Balanced | Bold |
|---|---|---|---|
| Lowest confidence to buy | 4 | 3 | 3 |
| Order size, share of account value | 3% | 5% | 10% |
| Most in one stock | 10% | 20% | 30% |
| Sell if a holding falls by | 5% | 8% | 12% |

Loss-limit sells do not count towards the 10-order limit. The smallest order is 10 USDT.

Same for all: starts with 10,000 pretend USDT; at most 10 orders a day; no new buys for the rest of the UTC day after a 5% daily loss; no buys when a market is paused or closed; no borrowing or short selling. The owner also picks which stocks are allowed (default: the whole list).

Loss-limit sells are fixed code and do not need the AI.

### Fills

- Use the output of a live quote for the exact size and direction, no older than 30 seconds.
- Take off 0.1% for slippage and 0.10 USDT for network cost. Both are assumptions and are labelled as such in the app.
- Reject a quote more than 20% from the reference price (the site's existing limit).
- No quote means no trade. Record "no liquidity" and try again next cycle. Never fall back to a reference price.
- Value holdings at what they could be sold for, not the buy price or reference price. If no fresh sell quote exists, show the last value and its age.

### When things break

| Problem | Behaviour |
|---|---|
| AI unavailable or its answer is invalid | No new buys. Loss-limit sells still run. Pages say the agent could not form a view. |
| Stock data unavailable | Skip the cycle. No trades. |
| Worker restarts or two copies run | One cycle lease, and one decision per agent per cycle enforced by the database. No duplicate trades. |
| Worker silent for 20 minutes | Pages say agents are offline and show the last update time. |
| Database unavailable | No trades. Pages show a plain error. |

## What people see

Every amount and result from an agent carries a **Pretend money** label.

- **Home** opens with the agent desk: what agents are doing now, the latest decisions with reasons, and one button, *Start an agent*.
- **Markets** adds the current view beside each stock on the tradable list. Others say *Not tracked*.
- **Stock page** shows each style's view and reason, which agents hold it, and *Let an agent trade this*. *Trade it yourself* stays.
- **Portfolio** has two separate sections, *Your wallet* and *Your agents*. Totals are never added together.
- **Agents** lists your agents and lets you create, pause, resume and stop them. The testnet agent moves to an *On-chain lab* section with its behaviour unchanged.
- **Monitor** joins Markets as a tab, and its old address redirects there.

```text
HOME                                        [Start an agent]
Agents are watching 20 stocks · next check in 6 min
-----------------------------------------------------------
Dip buyer      Bought NVDA  500 USDT          Pretend money
               "Down 4.1% today, still up on the week"
Gap finder     Waited
               "No gap is larger than the cost of trading"

STOCK PAGE · NVDA                       [Trade it yourself]
Dip buyer: Buy 4/5   Trend: Wait 2/5   Gap: Wait 1/5
Held by 3 agents               [Let an agent trade this]
```

**Starting an agent:** connect wallet, sign a free message, choose a style, risk level and stocks, then start. It acts at the next check.

**Pause** stops all trading, including loss-limit sells, and says so. **Stop** sells everything at live quotes and retires the agent; holdings with no quote are retried each cycle.

**House agents:** WOLV runs one Balanced agent per style from day one, so the site shows real activity to visitors who have not signed in.

**Privacy:** public pages show a generated agent name, its style and results, never a wallet address. People can add a private label that only they see.

## How it is built (builder's calls)

- **Separate worker**, `worker/paperWorker.ts`, same container image with its own start command. It holds no private keys, so it cannot move real funds, and it does not depend on the offline testnet worker.
- **Separate store**, `services/paperAgentStore.ts`, in the existing PostgreSQL, with its own migrations. Tables: agents, scans, scan prices, views, decisions, orders, positions, worker heartbeat. Decimal columns for money, never floating point.
- **Worker-safe Binance client.** Move the signed request code out of `lib/binance.ts` into a module without Next.js imports, used by both. The worker is limited to 2 requests a second.
- **Pure decision code**, `lib/paperAgentRules.ts`: no network or database, so every limit can be tested directly.
- **One execution interface** with a paper implementation only. A smart-account version can be added later.
- **Separate sign-in** for paper agents: own cookie, 24-hour session, open to any wallet. The existing allowlisted session and every existing control route stay exactly as they are and must reject the new cookie.
- **AI provider:** the existing `WOLV_AI_*` settings. The model gets numbers and tickers only, and output that fails validation is discarded.
- **Abuse limits:** 3 active agents per wallet, 100 user agents in total at launch, rate limits on sign-in and creation.
- **Off switch:** `WOLV_PAPER_AGENTS_ENABLED`, off by default.
- **History:** full snapshots kept 90 days. Decisions and orders are kept.
- Gold-on-dark brand unchanged. Errors use plain words: what happened and what to do.
- The old scanner is left alone and removed in a later clean-up.

## Build order

Each stage is its own reviewed pull request and is useful alone.

1. **Engine.** Client, store, rules, worker and the three house agents.
2. **Joined-up site.** Home, Markets, stock page and Portfolio read the shared record.
3. **Your own agents.** Open sign-in, create, pause and stop.

## Done when

- House agents run for 7 days with no duplicate orders, and cash plus holdings always reconcile to the order history.
- Every order links to the quote, view and limits behind it.
- Tests cover each limit, each failure in the table, a restart mid-cycle, and two workers at once.
- A test proves the paper sign-in is refused by every existing agent control route.
- Pages work from 360px wide, and no agent result appears without the pretend-money label.

## Needed from the owner before launch

- PR #31 merged.
- A working production database setting in Vercel.
- A host for the new worker (Railway or similar).
- An AI provider key. None is set in the local environment; production has not been checked.

## Not yet known

- Binance's exact rate limit for this key, which the website also uses. Refusals (code 42900) appeared at about 4 requests a second, so the worker stays at 2 and backs off when refused.
- Whether `ondo` tokens become tradable during US market hours. The rotating test will show it.
