import assert from "node:assert/strict";
import test from "node:test";
import { applyFill, fillOrder } from "../lib/paperFills.ts";

const TOKEN = "0x1111111111111111111111111111111111111111";
const NOW = 1_000_000;
const USD = 1_000_000n;
const ONE = 10n ** 18n;

const buy = (overrides = {}) => ({ direction: "BUY", token: TOKEN, ticker: "NVDA", amountIn: 500n * USD, cause: "VIEW", reason: "Test", ...overrides });
const sell = (overrides = {}) => ({ direction: "SELL", token: TOKEN, ticker: "NVDA", amountIn: 35n * ONE / 10n, cause: "VIEW", reason: "Test", ...overrides });
const quoteFor = (order, amountOut, overrides = {}) => ({ direction: order.direction, token: order.token, amountIn: order.amountIn, amountOut, tokenDecimals: 18, fetchedAt: NOW, ...overrides });
const REFERENCE = 142_857_142n; // 500 USDT for 3.5 tokens

function filled(order, amountOut) {
  const result = fillOrder(order, quoteFor(order, amountOut), REFERENCE, NOW);
  assert.equal(result.ok, true, result.reason);
  return result.fill;
}

test("buy takes 0.1% off the tokens and charges 0.10 USDT", () => {
  const fill = filled(buy(), 3_500_000_000_000_000_000n);
  assert.equal(fill.amountOut, 3_496_500_000_000_000_000n);
  assert.equal(fill.quoteAmountOut, 3_500_000_000_000_000_000n);
  assert.equal(fill.networkCostMicros, 100_000n);
  const after = applyFill(10_000n * USD, null, fill, 18);
  assert.equal(after.cashMicros, 9_499_900_000n);
  assert.equal(after.position.quantity, 3_496_500_000_000_000_000n);
  assert.equal(after.position.costMicros, 500_100_000n);
});

test("sell takes 0.1% and 0.10 USDT off the proceeds", () => {
  const position = { token: TOKEN, ticker: "NVDA", tokenDecimals: 18, quantity: 35n * ONE / 10n, costMicros: 480n * USD, lastValueMicros: 500n * USD, valuedAt: NOW };
  const after = applyFill(0n, position, filled(sell(), 500n * USD), 18);
  assert.equal(after.cashMicros, 499_400_000n);
  assert.equal(after.position, null, "selling everything removes the position");
});

test("buying more adds quantity and cost", () => {
  const first = applyFill(10_000n * USD, null, filled(buy(), 35n * ONE / 10n), 18);
  const second = applyFill(first.cashMicros, first.position, filled(buy(), 35n * ONE / 10n), 18);
  assert.equal(second.position.quantity, 6_993_000_000_000_000_000n);
  assert.equal(second.position.costMicros, 1_000_200_000n);
  assert.equal(second.cashMicros, 8_999_800_000n);
});

test("a partial sell reduces cost in proportion, rounded down", () => {
  const position = { token: TOKEN, ticker: "NVDA", tokenDecimals: 18, quantity: 3n * ONE, costMicros: 100n, lastValueMicros: 420n * USD, valuedAt: NOW };
  const order = sell({ amountIn: ONE });
  const after = applyFill(0n, position, filled(order, 142n * USD), 18);
  assert.equal(after.position.quantity, 2n * ONE);
  assert.equal(after.position.costMicros, 66n);
});

test("refuses a quote 30,001 ms old and accepts 30,000", () => {
  const order = buy();
  const quote = quoteFor(order, 35n * ONE / 10n);
  assert.equal(fillOrder(order, quote, REFERENCE, NOW + 30_000).ok, true);
  assert.equal(fillOrder(order, quote, REFERENCE, NOW + 30_001).ok, false);
});

test("refuses a price more than 20% from the reference, in both directions, or with no reference", () => {
  const order = sell({ amountIn: ONE });
  const at = (usd) => fillOrder(order, quoteFor(order, usd * USD), 100n * USD, NOW).ok;
  assert.deepEqual([at(120n), at(121n), at(80n), at(79n)], [true, false, true, false]);
  assert.equal(fillOrder(order, quoteFor(order, 100n * USD), null, NOW).ok, false);
});

test("refuses a quote that does not match the order, or returns nothing", () => {
  const order = buy();
  for (const wrong of [
    { token: "0x2222222222222222222222222222222222222222" },
    { direction: "SELL" },
    { amountIn: 1n },
    { amountOut: 0n },
  ]) assert.equal(fillOrder(order, quoteFor(order, 35n * ONE / 10n, wrong), REFERENCE, NOW).ok, false);
});

test("refuses to take cash below zero or sell more than is held", () => {
  assert.throws(() => applyFill(500n * USD, null, filled(buy(), 35n * ONE / 10n), 18), RangeError);
  assert.throws(() => applyFill(0n, null, filled(sell(), 500n * USD), 18), RangeError);
});
