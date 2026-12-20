import { NextResponse } from "next/server";
import { BSC_USDT_ADDRESS, EVM_ADDRESS_PATTERN, isPositiveUint256, isSafeOrderId, normalizeUint256 } from "@/lib/apiValidation";
import { isSpotRwaTokenAddress } from "@/lib/spotAssets";
import { BrowserTradeIntentStoreError, getDefaultBrowserTradeIntentStore } from "@/services/browserTradeIntentStore";
import { verifyBrowserExecutionIntent } from "@/services/browserTradeExecutionBoundary";
import { getApproveTransaction } from "@/lib/binance";
import { validateApprovalTransaction } from "@/lib/binanceExecutionValidation";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const tokenContractAddress = searchParams.get("tokenContractAddress");
    const toToken = searchParams.get("toToken");
    const approveAmount = searchParams.get("approveAmount");
    const wallet = searchParams.get("userWalletAddress");
    const quoteId = searchParams.get("quoteId");
    const quoteBinding = searchParams.get("quoteBinding");
    const executionId = searchParams.get("executionIntentId");
    const vendor = searchParams.get("vendor");

    if (!tokenContractAddress || !toToken || !approveAmount || !wallet || !quoteId || !quoteBinding || !executionId) {
      return NextResponse.json({ error: "Missing required trade intent parameters" }, { status: 400 });
    }
    if (
      tokenContractAddress.toLowerCase() !== BSC_USDT_ADDRESS.toLowerCase() ||
      !EVM_ADDRESS_PATTERN.test(toToken) ||
      !EVM_ADDRESS_PATTERN.test(wallet) ||
      !isPositiveUint256(approveAmount) ||
      !isSafeOrderId(quoteId) ||
      (vendor !== null && (vendor.length > 128 || /[\r\n]/.test(vendor)))
    ) return NextResponse.json({ error: "Invalid approval token, target asset, wallet, amount, or quote ID" }, { status: 400 });
    if (!await isSpotRwaTokenAddress(toToken)) {
      return NextResponse.json({ error: "Approvals are limited to supported spot tokenized assets" }, { status: 400 });
    }

    const amount = normalizeUint256(approveAmount)!;
    const verified = await verifyBrowserExecutionIntent({
      executionId,
      quoteId,
      quoteBinding,
      wallet,
      toToken,
      amount,
      consume: false,
      store: getDefaultBrowserTradeIntentStore(),
    });
    if (!verified.ok) {
      return NextResponse.json({ error: verified.reason, code: verified.code }, { status: verified.status });
    }

    const result = await getApproveTransaction(BSC_USDT_ADDRESS, amount, wallet);
    const resultData = (result as { data?: unknown }).data;
    const approval = Array.isArray(resultData) ? resultData[0] : resultData;
    const spender = approval && typeof approval === "object" && "dexContractAddress" in approval
      ? (approval as { dexContractAddress?: unknown }).dexContractAddress
      : undefined;
    const calldata = approval && typeof approval === "object" && "data" in approval
      ? (approval as { data?: unknown }).data
      : undefined;
    if (typeof spender !== "string" || typeof calldata !== "string") {
      return NextResponse.json({ error: "Binance did not return a valid USDT approval transaction" }, { status: 502 });
    }
    // The spender must be the router named in the signed quote, and the approval must be
    // for exactly the quoted USDT amount (never an unlimited allowance).
    const validation = validateApprovalTransaction({
      tokenAddress: BSC_USDT_ADDRESS,
      calldata,
      spender,
      quoteBoundSpender: verified.route.approveTarget!,
      trustedSpenders: [verified.route.approveTarget!],
      expectedAmount: amount,
      currentAllowance: "0",
    });
    if (!validation.ok) {
      return NextResponse.json({ error: validation.reason, code: "APPROVAL_REJECTED" }, { status: 409 });
    }
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error: unknown) {
    if (error instanceof BrowserTradeIntentStoreError) {
      console.error("Browser trade intent store failed:", error);
      return NextResponse.json({ error: "Durable trade-intent storage is unavailable." }, { status: 503 });
    }
    console.error("Error in approve-transaction API:", error);
    return NextResponse.json({ error: "Approval service is temporarily unavailable" }, { status: 502 });
  }
}
