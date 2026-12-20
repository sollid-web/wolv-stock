import { NextResponse } from "next/server";
import { EVM_ADDRESS_PATTERN, isPositiveUint256, isSafeOrderId, normalizeUint256 } from "@/lib/apiValidation";
import { isSpotRwaTokenAddress } from "@/lib/spotAssets";
import { BrowserTradeIntentStoreError, getDefaultBrowserTradeIntentStore } from "@/services/browserTradeIntentStore";
import { verifyBrowserExecutionIntent } from "@/services/browserTradeExecutionBoundary";
import { getAggregatorSwap } from "@/lib/binance";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const toToken = searchParams.get("toToken");
    const amountInput = searchParams.get("amount");
    const wallet = searchParams.get("userWalletAddress");
    const quoteId = searchParams.get("quoteId");
    const quoteBinding = searchParams.get("quoteBinding");
    const executionId = searchParams.get("executionIntentId");

    if (!toToken || !amountInput || !wallet || !quoteId || !quoteBinding || !executionId) {
      return NextResponse.json(
        { error: "Missing required trade intent parameters" },
        { status: 400 },
      );
    }
    if (
      !EVM_ADDRESS_PATTERN.test(toToken) ||
      !EVM_ADDRESS_PATTERN.test(wallet) ||
      !isPositiveUint256(amountInput) ||
      !isSafeOrderId(quoteId)
    ) return NextResponse.json({ error: "Invalid token, wallet, amount, or quote ID" }, { status: 400 });
    if (!await isSpotRwaTokenAddress(toToken)) {
      return NextResponse.json({ error: "Only supported spot tokenized assets can be swapped" }, { status: 400 });
    }

    const amount = normalizeUint256(amountInput)!;
    const verified = await verifyBrowserExecutionIntent({
      executionId,
      quoteId,
      quoteBinding,
      wallet,
      toToken,
      amount,
      consume: true,
      store: getDefaultBrowserTradeIntentStore(),
    });
    if (!verified.ok) {
      return NextResponse.json({ error: verified.reason, code: verified.code }, { status: verified.status });
    }

    const result = await getAggregatorSwap(toToken, amount, wallet, quoteId);
    const data = (result as { data?: unknown }).data;
    const swap = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
    const tx = swap?.tx && typeof swap.tx === "object" ? swap.tx as Record<string, unknown> : null;
    // The transaction must be a SWAP, sent from the user's own wallet, to the exact router
    // named in the signed quote. Anything else is refused before the wallet sees it.
    if (!swap || swap.executionMode !== "SWAP" || !tx) {
      return NextResponse.json({ error: "Binance did not return a SWAP transaction for this quote", code: "SWAP_REJECTED" }, { status: 502 });
    }
    if (
      typeof tx.from !== "string" || tx.from.toLowerCase() !== wallet.toLowerCase() ||
      typeof tx.to !== "string" || !EVM_ADDRESS_PATTERN.test(tx.to) ||
      tx.to.toLowerCase() !== verified.route.approveTarget!.toLowerCase() ||
      typeof tx.data !== "string" || !/^0x(?:[a-fA-F0-9]{2}){4,}$/.test(tx.data)
    ) {
      return NextResponse.json({ error: "Swap transaction does not match the quoted route and wallet", code: "SWAP_REJECTED" }, { status: 409 });
    }
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error: unknown) {
    if (error instanceof BrowserTradeIntentStoreError) {
      console.error("Browser trade intent store failed:", error);
      return NextResponse.json({ error: "Durable trade-intent storage is unavailable." }, { status: 503 });
    }
    console.error("Error in swap API:", error);
    return NextResponse.json({ error: "Swap service is temporarily unavailable" }, { status: 502 });
  }
}
