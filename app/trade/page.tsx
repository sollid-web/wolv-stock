import SiteHeader from "@/components/SiteHeader";
import Link from "next/link";
import Image from "next/image";
import { getRWATokenList, getRWAPlatforms } from "@/lib/binance";
import StockList from "@/components/StockList";
import CategoryTabs from "@/components/CategoryTabs";
import { RWA_TABS, parseTabId } from "@/lib/rwaData";
import GlobalNav from "@/components/GlobalNav";
import { filterSpotEligibleAssets } from "@/lib/compliance";
import { parseRwaAssetRecords, parseRwaPlatformRecords, type RwaAssetRecord, type RwaPlatformRecord } from "@/lib/spotAssets";

export const dynamic = "force-dynamic";

export default async function Trade({ searchParams }: { searchParams: Promise<{ tab?: string | string[] }> }) {
  const { tab } = await searchParams;
  const tabId = parseTabId(tab); // null = All (no tabId sent to Binance)
  const tabLabel = RWA_TABS.find((t) => t.id === tabId)?.label;
  const [platformResponse, list] = await Promise.all([
    getRWAPlatforms()
      .then((data: unknown) => ({ data: parseRwaPlatformRecords(data), err: null as string | null }))
      .catch((error: unknown) => ({
        data: [] as ReturnType<typeof parseRwaPlatformRecords>,
        err: (error instanceof Error ? error.message : String(error)).slice(0, 160),
      })),
    getRWATokenList(undefined, tabId ?? undefined)
      .then((data: unknown) => ({ data: parseRwaAssetRecords(data), err: null as string | null }))
      .catch((error: unknown) => ({
        data: [] as RwaAssetRecord[],
        err: (error instanceof Error ? error.message : String(error)).slice(0, 160),
      })),
  ]);
  const platforms: RwaPlatformRecord[] = platformResponse.data;
  const allTokens: RwaAssetRecord[] = filterSpotEligibleAssets<RwaAssetRecord>(list.data);
  const slim = allTokens.map((t) => ({
    tokenContractAddress: t.tokenContractAddress,
    tokenLogoUrl: t.tokenLogoUrl ?? undefined,
    underlyingTicker: t.underlyingTicker ?? "UNKNOWN",
    underlyingName: t.underlyingName ?? undefined,
    tokenName: t.tokenName ?? undefined,
    platformId: t.platformId ?? "unknown",
    tags: t.tags ?? [],
  }));

  return (
    <main className="wolv-app-shell min-h-screen pb-[calc(6rem+env(safe-area-inset-bottom))] text-white md:pb-0">
      <SiteHeader />

      <div className="mx-auto grid max-w-7xl grid-cols-3 gap-2 px-4 py-4 sm:flex sm:flex-wrap sm:gap-3 sm:px-6">
        {platforms.map((p) => (
          <div key={p.platformId} className="min-w-0 rounded-xl border border-[#1b1b35] bg-[#0e0e1c] px-3 py-3 sm:px-4">
            <div className="flex items-center gap-2 mb-1">
              {p.logoUrl && <Image src={p.logoUrl} width={20} height={20} className="rounded-full" alt={p.platformId} />}
              <span className="font-bold text-sm capitalize">{p.platformId}</span>
            </div>
            <div className="text-[#d9a80a] font-black text-xl">{list.err ? "—" : allTokens.filter((t) => t.platformId === p.platformId).length}</div>
            <div className="text-[#64748b] text-xs">{list.err ? "feed unavailable" : "on BSC"}</div>
          </div>
        ))}
        <div className="min-w-0 rounded-xl border border-[#d9a80a]/20 bg-[#0e0e1c] px-3 py-3 sm:px-4">
          <div className="mb-1 truncate text-sm font-bold text-white">Total</div>
          <div className="text-[#d9a80a] font-black text-xl">{list.err ? "—" : allTokens.length}</div>
          <div className="text-[#64748b] text-xs">{list.err ? "feed unavailable" : "on BSC chain"}</div>
        </div>
      </div>

      <CategoryTabs active={tabId} basePath="/trade" />

      {platformResponse.err && (
        <div role="status" className="mx-4 sm:mx-6 mb-3 text-xs text-yellow-500 bg-yellow-900/10 border border-yellow-800/40 rounded-xl p-3">
          Platform metadata is temporarily unavailable: {platformResponse.err}
        </div>
      )}

      {list.err && (
        <div className="mx-4 sm:mx-6 mb-3 text-xs text-yellow-500 bg-yellow-900/10 border border-yellow-800/40 rounded-xl p-3">
          Couldn&apos;t load {tabLabel ?? "the token list"}: {list.err}
          {tabId != null && (
            <> · <Link href="/trade" className="underline">show all</Link></>
          )}
        </div>
      )}

      <div className="px-4 sm:px-6 pb-10">
        <h2 className="mb-4 text-xl font-bold text-center">Select an Asset to Trade</h2>
        <StockList key={tabId ?? "all"} tokens={slim} category={tabLabel} feedUnavailable={list.err != null} />
      </div>

      <GlobalNav />
    </main>
  );
}
