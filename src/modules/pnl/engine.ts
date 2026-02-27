import { prisma } from "../../db/client";
import { Decimal, ZERO, dec } from "../../lib/math";
import { logger } from "../../logger";
import type { TradeForAccounting } from "./accounting";
import { AvgCostEngine, FifoEngine, createAccountingEngine } from "./accounting";
import { EthUsdProvider, LocalJsonEthUsdProvider, buildCacheKey, resolvePriceForTrade } from "./pricing";
import { reconstructTrades } from "./trade-reconstructor";
import type { CostMethod, RecomputeInput, ReconstructedTrade, TokenPnlSummary, WalletSummary } from "./types";

// ── Recompute pipeline ───────────────────────────────────────────────────────

export interface RecomputeResult {
  walletId: number;
  tradesCreated: number;
  skippedTxs: number;
  lotsFifo: number;
  lotsAvg: number;
  pnlEventsFifo: number;
  pnlEventsAvg: number;
}

export class PnlEngine {
  private ethUsdProvider: EthUsdProvider;

  constructor(ethUsdProvider?: EthUsdProvider) {
    this.ethUsdProvider = ethUsdProvider ?? new LocalJsonEthUsdProvider();
  }

  /**
   * Full idempotent recompute: parse txs → deltas → trades → lots → PnL events → snapshot.
   */
  async recompute(input: RecomputeInput): Promise<RecomputeResult> {
    const { chainId, wallet: walletAddr, txs, tokenDecimals: decOverrides } = input;
    const walletLower = walletAddr.toLowerCase();

    // 1. Ensure wallet exists
    const wallet = await prisma.wallet.upsert({
      where: { chainId_address: { chainId, address: walletLower } },
      create: { chainId, address: walletLower },
      update: {},
    });

    // 2. Build token decimals map (merge defaults + overrides)
    const tokenDecimals = await this.buildDecimalsMap(chainId, decOverrides);

    // 3. Reconstruct trades (pure)
    const { trades, skippedTxHashes } = reconstructTrades(chainId, walletLower, txs, tokenDecimals);

    logger.info({ chainId, wallet: walletLower, trades: trades.length, skipped: skippedTxHashes.length }, "trade reconstruction complete");

    // 4. Persist raw txs + deltas + trades (upsert for idempotency)
    await this.persistTxData(chainId, wallet.id, txs, trades, tokenDecimals);

    // 5. Reload all trades from DB for this wallet+chain (sorted chronologically)
    const dbTrades = await prisma.trade.findMany({
      where: { chainId, walletId: wallet.id },
      orderBy: { timestamp: "asc" },
    });

    // 6. Delete existing lots + pnl_events for both methods (idempotent recompute)
    await prisma.lot.deleteMany({ where: { chainId, walletId: wallet.id } });
    await prisma.pnlEvent.deleteMany({ where: { chainId, walletId: wallet.id } });
    await prisma.walletSnapshot.deleteMany({ where: { chainId, walletId: wallet.id } });

    // 7. Run accounting for both FIFO and AVG
    const fifoResult = await this.runAccounting("FIFO", chainId, wallet.id, dbTrades);
    const avgResult = await this.runAccounting("AVG", chainId, wallet.id, dbTrades);

    // 8. Build and persist snapshots
    await this.buildSnapshot("FIFO", chainId, wallet.id);
    await this.buildSnapshot("AVG", chainId, wallet.id);

    return {
      walletId: wallet.id,
      tradesCreated: trades.length,
      skippedTxs: skippedTxHashes.length,
      lotsFifo: fifoResult.lots,
      lotsAvg: avgResult.lots,
      pnlEventsFifo: fifoResult.events,
      pnlEventsAvg: avgResult.events,
    };
  }

  // ── Persistence helpers ──────────────────────────────────────────────────

  private async persistTxData(
    chainId: number,
    walletId: number,
    txs: RecomputeInput["txs"],
    trades: ReconstructedTrade[],
    tokenDecimals: Record<string, number>,
  ): Promise<void> {
    for (const tx of txs) {
      // Upsert raw transaction
      const rawTx = await prisma.rawTransaction.upsert({
        where: { chainId_txHash: { chainId, txHash: tx.txHash } },
        create: {
          chainId,
          walletId,
          txHash: tx.txHash,
          blockNumber: tx.blockNumber,
          timestamp: new Date(tx.timestamp * 1000),
          fromAddr: tx.from,
          toAddr: tx.to,
          value: tx.value,
          gasUsed: tx.gasUsed,
          effectiveGasPrice: tx.effectiveGasPrice,
          status: tx.status,
        },
        update: {
          blockNumber: tx.blockNumber,
          timestamp: new Date(tx.timestamp * 1000),
          fromAddr: tx.from,
          toAddr: tx.to,
          value: tx.value,
          gasUsed: tx.gasUsed,
          effectiveGasPrice: tx.effectiveGasPrice,
          status: tx.status,
        },
      });

      // Find the matching reconstructed trade for deltas
      const matchedTrade = trades.find((t) => t.txHash === tx.txHash);
      if (matchedTrade) {
        // Upsert token deltas
        for (const delta of matchedTrade.deltas) {
          await prisma.tokenDelta.upsert({
            where: {
              chainId_walletId_txId_tokenAddress: {
                chainId,
                walletId,
                txId: rawTx.id,
                tokenAddress: delta.tokenAddress,
              },
            },
            create: {
              chainId,
              walletId,
              txId: rawTx.id,
              tokenAddress: delta.tokenAddress,
              deltaRaw: delta.deltaRaw.toFixed(0),
              deltaHuman: delta.deltaHuman.toString(),
            },
            update: {
              deltaRaw: delta.deltaRaw.toFixed(0),
              deltaHuman: delta.deltaHuman.toString(),
            },
          });
        }

        // Resolve price
        const price = await resolvePriceForTrade(chainId, matchedTrade, this.ethUsdProvider);

        // Cache price
        const cacheKey = buildCacheKey(chainId, matchedTrade.subjectToken, matchedTrade.timestamp);
        await prisma.priceCache.upsert({
          where: {
            chainId_tokenAddress_timestampBucket: cacheKey,
          },
          create: {
            ...cacheKey,
            priceUsd: price.priceUsd.toString(),
            priceEth: price.priceEth.toString(),
            source: price.source,
          },
          update: {
            priceUsd: price.priceUsd.toString(),
            priceEth: price.priceEth.toString(),
            source: price.source,
          },
        });

        // Upsert trade
        await prisma.trade.upsert({
          where: { chainId_walletId_txHash: { chainId, walletId, txHash: tx.txHash } },
          create: {
            chainId,
            walletId,
            txId: rawTx.id,
            txHash: matchedTrade.txHash,
            timestamp: matchedTrade.timestamp,
            tokenIn: matchedTrade.tokenIn,
            tokenOut: matchedTrade.tokenOut,
            amountIn: matchedTrade.amountIn.toString(),
            amountOut: matchedTrade.amountOut.toString(),
            priceUsd: price.priceUsd.toString(),
            priceEth: price.priceEth.toString(),
            priceSource: price.source,
            gasFeeEth: matchedTrade.gasFeeEth.toString(),
            gasFeeUsd: price.gasFeeUsd.toString(),
            confidence: matchedTrade.confidence,
            isBuy: matchedTrade.isBuy,
            subjectToken: matchedTrade.subjectToken,
          },
          update: {
            txId: rawTx.id,
            timestamp: matchedTrade.timestamp,
            tokenIn: matchedTrade.tokenIn,
            tokenOut: matchedTrade.tokenOut,
            amountIn: matchedTrade.amountIn.toString(),
            amountOut: matchedTrade.amountOut.toString(),
            priceUsd: price.priceUsd.toString(),
            priceEth: price.priceEth.toString(),
            priceSource: price.source,
            gasFeeEth: matchedTrade.gasFeeEth.toString(),
            gasFeeUsd: price.gasFeeUsd.toString(),
            confidence: matchedTrade.confidence,
            isBuy: matchedTrade.isBuy,
            subjectToken: matchedTrade.subjectToken,
          },
        });

        // Upsert token metadata for subject token
        await prisma.tokenMetadata.upsert({
          where: { chainId_address: { chainId, address: matchedTrade.subjectToken } },
          create: { chainId, address: matchedTrade.subjectToken, decimals: tokenDecimals[matchedTrade.subjectToken] ?? 18 },
          update: {},
        });
      }
    }
  }

  private async runAccounting(
    method: CostMethod,
    chainId: number,
    walletId: number,
    dbTrades: Awaited<ReturnType<typeof prisma.trade.findMany>>,
  ): Promise<{ lots: number; events: number }> {
    const engine = createAccountingEngine(method);

    for (const t of dbTrades) {
      const trade: TradeForAccounting = {
        tradeId: t.id,
        timestamp: t.timestamp,
        subjectToken: t.subjectToken,
        isBuy: t.isBuy,
        qty: t.isBuy ? dec(t.amountOut) : dec(t.amountIn),
        priceUsd: dec(t.priceUsd),
        priceEth: dec(t.priceEth),
        gasFeeUsd: dec(t.gasFeeUsd),
      };
      engine.processTrade(trade);
    }

    // Persist lots
    const lots = engine.getLots();
    for (const lot of lots) {
      await prisma.lot.create({
        data: {
          chainId,
          walletId,
          tokenAddress: lot.tokenAddress,
          tradeId: lot.tradeId,
          method: lot.method,
          qtyOriginal: lot.qtyOriginal.toString(),
          qtyRemaining: lot.qtyRemaining.toString(),
          costBasisUsd: lot.costBasisUsd.toString(),
          costBasisEth: lot.costBasisEth.toString(),
          openedAt: lot.openedAt,
          closedAt: lot.closedAt,
        },
      });
    }

    // Persist PnL events
    const events = engine.getPnlEvents();
    for (const evt of events) {
      await prisma.pnlEvent.create({
        data: {
          chainId,
          walletId,
          tradeId: evt.tradeId,
          tokenAddress: evt.tokenAddress,
          method: evt.method,
          qtySold: evt.qtySold.toString(),
          costBasisUsd: evt.costBasisUsd.toString(),
          proceedsUsd: evt.proceedsUsd.toString(),
          realizedPnlUsd: evt.realizedPnlUsd.toString(),
          costBasisEth: evt.costBasisEth.toString(),
          proceedsEth: evt.proceedsEth.toString(),
          realizedPnlEth: evt.realizedPnlEth.toString(),
          gasFeeUsd: evt.gasFeeUsd.toString(),
          netPnlUsd: evt.netPnlUsd.toString(),
          timestamp: evt.timestamp,
        },
      });
    }

    return { lots: lots.length, events: events.length };
  }

  private async buildSnapshot(method: CostMethod, chainId: number, walletId: number): Promise<void> {
    const events = await prisma.pnlEvent.findMany({
      where: { chainId, walletId, method },
    });
    const trades = await prisma.trade.findMany({
      where: { chainId, walletId },
    });
    const openLots = await prisma.lot.findMany({
      where: { chainId, walletId, method, NOT: { qtyRemaining: "0" } },
    });

    let totalRealizedUsd = ZERO;
    let totalGasFeeUsd = ZERO;
    let winCount = 0;
    let lossCount = 0;

    for (const evt of events) {
      totalRealizedUsd = totalRealizedUsd.plus(dec(evt.realizedPnlUsd));
      totalGasFeeUsd = totalGasFeeUsd.plus(dec(evt.gasFeeUsd));
      if (dec(evt.netPnlUsd).gt(ZERO)) winCount++;
      else if (dec(evt.netPnlUsd).lt(ZERO)) lossCount++;
    }

    // Unrealized PnL: use last known price for each token with open lots
    let totalUnrealizedUsd = ZERO;
    const tokenSet = new Set(openLots.map((l) => l.tokenAddress));
    for (const token of tokenSet) {
      const lastPrice = await prisma.priceCache.findFirst({
        where: { chainId, tokenAddress: token },
        orderBy: { timestampBucket: "desc" },
      });

      const currentPriceUsd = lastPrice ? dec(lastPrice.priceUsd) : ZERO;
      const lotsForToken = openLots.filter((l) => l.tokenAddress === token);

      for (const lot of lotsForToken) {
        const qty = dec(lot.qtyRemaining);
        const costPerUnit = dec(lot.costBasisUsd);
        const unrealized = qty.times(currentPriceUsd.minus(costPerUnit));
        totalUnrealizedUsd = totalUnrealizedUsd.plus(unrealized);
      }
    }

    const totalNetPnlUsd = totalRealizedUsd.minus(totalGasFeeUsd).plus(totalUnrealizedUsd);

    await prisma.walletSnapshot.create({
      data: {
        chainId,
        walletId,
        method,
        totalRealizedUsd: totalRealizedUsd.toString(),
        totalUnrealizedUsd: totalUnrealizedUsd.toString(),
        totalGasFeeUsd: totalGasFeeUsd.toString(),
        totalNetPnlUsd: totalNetPnlUsd.toString(),
        tokenCount: tokenSet.size,
        tradeCount: trades.length,
        winCount,
        lossCount,
      },
    });
  }

  // ── Query helpers ──────────────────────────────────────────────────────

  async getSummary(chainId: number, walletAddr: string, method: CostMethod): Promise<WalletSummary | null> {
    const wallet = await prisma.wallet.findUnique({
      where: { chainId_address: { chainId, address: walletAddr.toLowerCase() } },
    });
    if (!wallet) return null;

    const snapshot = await prisma.walletSnapshot.findFirst({
      where: { chainId, walletId: wallet.id, method },
      orderBy: { computedAt: "desc" },
    });

    const tokens = await this.getTokenSummaries(chainId, wallet.id, method);

    return {
      chainId,
      wallet: walletAddr.toLowerCase(),
      method,
      totalRealizedUsd: snapshot?.totalRealizedUsd ?? "0",
      totalUnrealizedUsd: snapshot?.totalUnrealizedUsd ?? "0",
      totalGasFeeUsd: snapshot?.totalGasFeeUsd ?? "0",
      totalNetPnlUsd: snapshot?.totalNetPnlUsd ?? "0",
      tokenCount: snapshot?.tokenCount ?? 0,
      tradeCount: snapshot?.tradeCount ?? 0,
      winCount: snapshot?.winCount ?? 0,
      lossCount: snapshot?.lossCount ?? 0,
      tokens,
    };
  }

  private async getTokenSummaries(chainId: number, walletId: number, method: CostMethod): Promise<TokenPnlSummary[]> {
    const trades = await prisma.trade.findMany({
      where: { chainId, walletId },
    });

    const tokenAddrs = [...new Set(trades.map((t) => t.subjectToken))];
    const summaries: TokenPnlSummary[] = [];

    for (const tokenAddr of tokenAddrs) {
      const meta = await prisma.tokenMetadata.findUnique({
        where: { chainId_address: { chainId, address: tokenAddr } },
      });

      const buyTrades = trades.filter((t) => t.subjectToken === tokenAddr && t.isBuy);
      const sellTrades = trades.filter((t) => t.subjectToken === tokenAddr && !t.isBuy);

      let totalBought = ZERO;
      let totalSold = ZERO;
      for (const bt of buyTrades) totalBought = totalBought.plus(dec(bt.amountOut));
      for (const st of sellTrades) totalSold = totalSold.plus(dec(st.amountIn));

      const remainingQty = totalBought.minus(totalSold).gt(ZERO)
        ? totalBought.minus(totalSold)
        : ZERO;

      const openLots = await prisma.lot.findMany({
        where: { chainId, walletId, tokenAddress: tokenAddr, method, NOT: { qtyRemaining: "0" } },
      });

      // For AVG method, compute avg cost from total spent / total bought
      // For FIFO, compute from open lots
      let avgCost = ZERO;
      if (method === "FIFO") {
        let weightedSum = ZERO;
        let totalOpenQty = ZERO;
        for (const lot of openLots) {
          const q = dec(lot.qtyRemaining);
          totalOpenQty = totalOpenQty.plus(q);
          weightedSum = weightedSum.plus(q.times(dec(lot.costBasisUsd)));
        }
        if (totalOpenQty.gt(ZERO)) avgCost = weightedSum.div(totalOpenQty);
      } else {
        let totalCost = ZERO;
        for (const bt of buyTrades) totalCost = totalCost.plus(dec(bt.amountIn).times(dec(bt.priceUsd)).div(dec(bt.amountOut)));
        // Weighted avg = sum(qty * costPerUnit) / totalQty
        let weightedCost = ZERO;
        for (const bt of buyTrades) {
          const qty = dec(bt.amountOut);
          const unitCost = dec(bt.priceUsd);
          weightedCost = weightedCost.plus(qty.times(unitCost));
        }
        if (totalBought.gt(ZERO)) avgCost = weightedCost.div(totalBought);
      }

      const events = await prisma.pnlEvent.findMany({
        where: { chainId, walletId, tokenAddress: tokenAddr, method },
      });
      let realizedPnl = ZERO;
      for (const evt of events) realizedPnl = realizedPnl.plus(dec(evt.netPnlUsd));

      const lastPrice = await prisma.priceCache.findFirst({
        where: { chainId, tokenAddress: tokenAddr },
        orderBy: { timestampBucket: "desc" },
      });
      const currentPrice = lastPrice ? dec(lastPrice.priceUsd) : ZERO;
      const unrealizedPnl = remainingQty.times(currentPrice.minus(avgCost));

      summaries.push({
        tokenAddress: tokenAddr,
        symbol: meta?.symbol ?? "???",
        totalBought: totalBought.toString(),
        totalSold: totalSold.toString(),
        remainingQty: remainingQty.toString(),
        avgCostBasis: avgCost.toString(),
        realizedPnlUsd: realizedPnl.toString(),
        unrealizedPnlUsd: unrealizedPnl.toString(),
        totalPnlUsd: realizedPnl.plus(unrealizedPnl).toString(),
        tradeCount: buyTrades.length + sellTrades.length,
      });
    }

    return summaries;
  }

  async getTrades(chainId: number, walletAddr: string, limit: number = 50) {
    const wallet = await prisma.wallet.findUnique({
      where: { chainId_address: { chainId, address: walletAddr.toLowerCase() } },
    });
    if (!wallet) return [];

    return prisma.trade.findMany({
      where: { chainId, walletId: wallet.id },
      orderBy: { timestamp: "desc" },
      take: limit,
    });
  }

  async getPnlEvents(chainId: number, walletAddr: string, tokenAddress?: string, method?: CostMethod) {
    const wallet = await prisma.wallet.findUnique({
      where: { chainId_address: { chainId, address: walletAddr.toLowerCase() } },
    });
    if (!wallet) return [];

    return prisma.pnlEvent.findMany({
      where: {
        chainId,
        walletId: wallet.id,
        ...(tokenAddress ? { tokenAddress: tokenAddress.toLowerCase() } : {}),
        ...(method ? { method } : {}),
      },
      orderBy: { timestamp: "asc" },
    });
  }

  private async buildDecimalsMap(
    chainId: number,
    overrides?: Record<string, number>,
  ): Promise<Record<string, number>> {
    const result: Record<string, number> = {};

    const cached = await prisma.tokenMetadata.findMany({ where: { chainId } });
    for (const meta of cached) {
      result[meta.address.toLowerCase()] = meta.decimals;
    }

    if (overrides) {
      for (const [addr, dec] of Object.entries(overrides)) {
        result[addr.toLowerCase()] = dec;
      }
    }

    return result;
  }
}
