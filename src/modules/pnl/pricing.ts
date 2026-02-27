import * as fs from "fs";
import * as path from "path";
import { Decimal, ZERO, dec, floorToHour } from "../../lib/math";
import { isStablecoin, isWeth } from "../chain/config";
import type { PriceSource, ReconstructedTrade } from "./types";

// ── Pluggable ETH/USD provider interface ─────────────────────────────────────

export interface EthUsdProvider {
  getEthUsdPrice(timestamp: Date): Promise<Decimal>;
}

/**
 * Stub provider: reads historical ETH/USD from a local JSON file.
 * Format: array of { timestamp: number (epoch seconds), price: number }.
 * Returns the price from the closest earlier entry.
 */
export class LocalJsonEthUsdProvider implements EthUsdProvider {
  private entries: { timestamp: number; price: number }[] = [];

  constructor(filePath?: string) {
    const resolvedPath = filePath ?? path.resolve(__dirname, "../../../demo/eth-usd-prices.json");
    if (fs.existsSync(resolvedPath)) {
      this.entries = JSON.parse(fs.readFileSync(resolvedPath, "utf-8"));
      this.entries.sort((a, b) => a.timestamp - b.timestamp);
    }
  }

  async getEthUsdPrice(timestamp: Date): Promise<Decimal> {
    const ts = Math.floor(timestamp.getTime() / 1000);

    let best: { timestamp: number; price: number } | null = null;
    for (const entry of this.entries) {
      if (entry.timestamp <= ts) {
        best = entry;
      } else {
        break;
      }
    }

    return best ? new Decimal(best.price) : new Decimal("3000");
  }
}

// ── Price resolution result ──────────────────────────────────────────────────

export interface ResolvedPrice {
  priceUsd: Decimal;
  priceEth: Decimal;
  source: PriceSource;
  ethUsdAtTime: Decimal;
  gasFeeUsd: Decimal;
}

// ── Resolve prices for a trade ───────────────────────────────────────────────

export async function resolvePriceForTrade(
  chainId: number,
  trade: ReconstructedTrade,
  ethUsdProvider: EthUsdProvider,
): Promise<ResolvedPrice> {
  const ethUsd = await ethUsdProvider.getEthUsdPrice(trade.timestamp);
  const gasFeeUsd = trade.gasFeeEth.times(ethUsd);

  // Determine which side is the "quote" side
  const inIsStable = isStablecoin(chainId, trade.tokenIn);
  const outIsStable = isStablecoin(chainId, trade.tokenOut);
  const inIsWeth = isWeth(chainId, trade.tokenIn);
  const outIsWeth = isWeth(chainId, trade.tokenOut);

  // Case A: one side is a stablecoin → infer USD price from ratio
  if (inIsStable || outIsStable) {
    const stableAmount = inIsStable ? trade.amountIn : trade.amountOut;
    const subjectAmount = trade.isBuy ? trade.amountOut : trade.amountIn;

    if (subjectAmount.isZero()) {
      return { priceUsd: ZERO, priceEth: ZERO, source: "UNKNOWN", ethUsdAtTime: ethUsd, gasFeeUsd };
    }

    const priceUsd = stableAmount.div(subjectAmount);
    const priceEth = ethUsd.isZero() ? ZERO : priceUsd.div(ethUsd);
    return { priceUsd, priceEth, source: "STABLECOIN_RATIO", ethUsdAtTime: ethUsd, gasFeeUsd };
  }

  // Case B: one side is WETH → infer ETH price, then USD
  if (inIsWeth || outIsWeth) {
    const wethAmount = inIsWeth ? trade.amountIn : trade.amountOut;
    const subjectAmount = trade.isBuy ? trade.amountOut : trade.amountIn;

    if (subjectAmount.isZero()) {
      return { priceUsd: ZERO, priceEth: ZERO, source: "UNKNOWN", ethUsdAtTime: ethUsd, gasFeeUsd };
    }

    const priceEth = wethAmount.div(subjectAmount);
    const priceUsd = priceEth.times(ethUsd);
    return { priceUsd, priceEth, source: "WETH_RATIO", ethUsdAtTime: ethUsd, gasFeeUsd };
  }

  // Case C: neither side is a known quote asset
  return { priceUsd: ZERO, priceEth: ZERO, source: "UNKNOWN", ethUsdAtTime: ethUsd, gasFeeUsd };
}

// ── Price cache helpers ──────────────────────────────────────────────────────

export function buildCacheKey(chainId: number, tokenAddress: string, timestamp: Date) {
  return {
    chainId,
    tokenAddress: tokenAddress.toLowerCase(),
    timestampBucket: floorToHour(timestamp),
  };
}
