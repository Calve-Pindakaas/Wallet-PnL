import { Decimal, ZERO, fromRaw, weiToEth } from "../../lib/math";
import { isQuoteAsset, isStablecoin, isWeth } from "../chain/config";
import type { Confidence, ReconstructedTrade, TokenDeltaEntry, TransferLog, TxInput } from "./types";

const DEFAULT_DECIMALS = 18;
/** Deltas with absolute human-readable value below this are treated as dust and ignored. */
const DUST_THRESHOLD = new Decimal("0.000000001");

/**
 * Compute net token deltas for a wallet from a list of Transfer logs.
 * Transfer(from=wallet) → negative; Transfer(to=wallet) → positive.
 */
export function computeNetDeltas(
  wallet: string,
  transfers: TransferLog[],
  tokenDecimals: Record<string, number>,
): TokenDeltaEntry[] {
  const walletLower = wallet.toLowerCase();
  const deltaMap = new Map<string, Decimal>();

  for (const t of transfers) {
    const token = t.token.toLowerCase();
    const raw = new Decimal(t.value);
    const current = deltaMap.get(token) ?? ZERO;

    if (t.from.toLowerCase() === walletLower) {
      deltaMap.set(token, current.minus(raw));
    }
    if (t.to.toLowerCase() === walletLower) {
      deltaMap.set(token, current.plus(raw));
    }
  }

  const entries: TokenDeltaEntry[] = [];
  for (const [tokenAddress, deltaRaw] of deltaMap) {
    const decimals = tokenDecimals[tokenAddress] ?? DEFAULT_DECIMALS;
    const deltaHuman = fromRaw(deltaRaw.toFixed(0), decimals);
    if (deltaHuman.abs().lte(DUST_THRESHOLD)) continue;
    entries.push({ tokenAddress, deltaRaw, deltaHuman, decimals });
  }

  return entries;
}

/**
 * Determine dominant tokenIn (most negative delta) and tokenOut (most positive delta).
 * Returns null if no clear pair exists.
 */
function identifySwapPair(
  deltas: TokenDeltaEntry[],
): { tokenIn: TokenDeltaEntry; tokenOut: TokenDeltaEntry; confidence: Confidence } | null {
  const negatives = deltas.filter((d) => d.deltaHuman.isNeg()).sort((a, b) => a.deltaHuman.cmp(b.deltaHuman));
  const positives = deltas.filter((d) => d.deltaHuman.isPos()).sort((a, b) => b.deltaHuman.cmp(a.deltaHuman));

  if (negatives.length === 0 || positives.length === 0) return null;

  const tokenIn = negatives[0];
  const tokenOut = positives[0];

  let confidence: Confidence;
  if (negatives.length === 1 && positives.length === 1) {
    confidence = "HIGH";
  } else if (negatives.length <= 2 && positives.length <= 2) {
    confidence = "MED";
  } else {
    confidence = "LOW";
  }

  return { tokenIn, tokenOut, confidence };
}

/**
 * Determine which token is the "subject" (interesting non-quote token)
 * and whether the trade is a buy or sell.
 */
function classifyDirection(
  chainId: number,
  tokenIn: string,
  tokenOut: string,
): { isBuy: boolean; subjectToken: string } {
  const inIsQuote = isQuoteAsset(chainId, tokenIn);
  const outIsQuote = isQuoteAsset(chainId, tokenOut);

  if (inIsQuote && !outIsQuote) {
    return { isBuy: true, subjectToken: tokenOut };
  }
  if (!inIsQuote && outIsQuote) {
    return { isBuy: false, subjectToken: tokenIn };
  }
  // Both quote or both non-quote: default to treating tokenOut as subject (buy)
  return { isBuy: true, subjectToken: tokenOut };
}

/**
 * Reconstruct trades from a batch of transactions.
 * Pure function: no DB or side-effects.
 */
export function reconstructTrades(
  chainId: number,
  wallet: string,
  txs: TxInput[],
  tokenDecimals: Record<string, number>,
): { trades: ReconstructedTrade[]; skippedTxHashes: string[] } {
  const trades: ReconstructedTrade[] = [];
  const skippedTxHashes: string[] = [];

  for (const tx of txs) {
    if (tx.status !== 1) {
      skippedTxHashes.push(tx.txHash);
      continue;
    }

    const deltas = computeNetDeltas(wallet, tx.transfers, tokenDecimals);
    const pair = identifySwapPair(deltas);

    if (!pair) {
      skippedTxHashes.push(tx.txHash);
      continue;
    }

    const gasFeeEth = weiToEth(
      new Decimal(tx.gasUsed).times(new Decimal(tx.effectiveGasPrice)).toFixed(0),
    );

    const { isBuy, subjectToken } = classifyDirection(
      chainId,
      pair.tokenIn.tokenAddress,
      pair.tokenOut.tokenAddress,
    );

    trades.push({
      txHash: tx.txHash,
      blockNumber: tx.blockNumber,
      timestamp: new Date(tx.timestamp * 1000),
      tokenIn: pair.tokenIn.tokenAddress,
      tokenOut: pair.tokenOut.tokenAddress,
      amountIn: pair.tokenIn.deltaHuman.abs(),
      amountOut: pair.tokenOut.deltaHuman.abs(),
      gasFeeEth,
      confidence: pair.confidence,
      isBuy,
      subjectToken,
      deltas,
    });
  }

  return { trades, skippedTxHashes };
}
