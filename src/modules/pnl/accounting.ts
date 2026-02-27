import { Decimal, ZERO, dec } from "../../lib/math";
import type { CostMethod } from "./types";

// ── In-memory lot for computation (before persisting) ────────────────────────

export interface ComputedLot {
  tokenAddress: string;
  tradeId: number;
  method: CostMethod;
  qtyOriginal: Decimal;
  qtyRemaining: Decimal;
  costBasisUsd: Decimal;
  costBasisEth: Decimal;
  openedAt: Date;
  closedAt: Date | null;
}

export interface ComputedPnlEvent {
  tradeId: number;
  tokenAddress: string;
  method: CostMethod;
  qtySold: Decimal;
  costBasisUsd: Decimal;
  proceedsUsd: Decimal;
  realizedPnlUsd: Decimal;
  costBasisEth: Decimal;
  proceedsEth: Decimal;
  realizedPnlEth: Decimal;
  gasFeeUsd: Decimal;
  netPnlUsd: Decimal;
  timestamp: Date;
}

// ── Trade input for the accounting engine ────────────────────────────────────

export interface TradeForAccounting {
  tradeId: number;
  timestamp: Date;
  subjectToken: string;
  isBuy: boolean;
  /** Quantity of the subject token traded (positive) */
  qty: Decimal;
  /** Per-unit price in USD */
  priceUsd: Decimal;
  /** Per-unit price in ETH */
  priceEth: Decimal;
  /** Gas fee in USD for this tx */
  gasFeeUsd: Decimal;
}

// ── FIFO Engine ──────────────────────────────────────────────────────────────

export class FifoEngine {
  /** lots[tokenAddress] = queue of open lots (oldest first) */
  private lots: Map<string, ComputedLot[]> = new Map();
  private pnlEvents: ComputedPnlEvent[] = [];
  private allLots: ComputedLot[] = [];

  processTrade(trade: TradeForAccounting): void {
    if (trade.isBuy) {
      this.openLot(trade);
    } else {
      this.closeLots(trade);
    }
  }

  private openLot(trade: TradeForAccounting): void {
    const lot: ComputedLot = {
      tokenAddress: trade.subjectToken,
      tradeId: trade.tradeId,
      method: "FIFO",
      qtyOriginal: trade.qty,
      qtyRemaining: trade.qty,
      costBasisUsd: trade.priceUsd,
      costBasisEth: trade.priceEth,
      openedAt: trade.timestamp,
      closedAt: null,
    };

    const queue = this.lots.get(trade.subjectToken) ?? [];
    queue.push(lot);
    this.lots.set(trade.subjectToken, queue);
    this.allLots.push(lot);
  }

  private closeLots(trade: TradeForAccounting): void {
    const queue = this.lots.get(trade.subjectToken) ?? [];
    let remaining = trade.qty;
    let totalCostUsd = ZERO;
    let totalCostEth = ZERO;

    while (remaining.gt(ZERO) && queue.length > 0) {
      const lot = queue[0];
      const consume = Decimal.min(remaining, lot.qtyRemaining);

      totalCostUsd = totalCostUsd.plus(consume.times(lot.costBasisUsd));
      totalCostEth = totalCostEth.plus(consume.times(lot.costBasisEth));
      lot.qtyRemaining = lot.qtyRemaining.minus(consume);
      remaining = remaining.minus(consume);

      if (lot.qtyRemaining.isZero()) {
        lot.closedAt = trade.timestamp;
        queue.shift();
      }
    }

    const qtySold = trade.qty.minus(remaining);
    if (qtySold.isZero()) return;

    const proceedsUsd = qtySold.times(trade.priceUsd);
    const proceedsEth = qtySold.times(trade.priceEth);
    const realizedPnlUsd = proceedsUsd.minus(totalCostUsd);
    const realizedPnlEth = proceedsEth.minus(totalCostEth);
    const netPnlUsd = realizedPnlUsd.minus(trade.gasFeeUsd);

    this.pnlEvents.push({
      tradeId: trade.tradeId,
      tokenAddress: trade.subjectToken,
      method: "FIFO",
      qtySold,
      costBasisUsd: totalCostUsd,
      proceedsUsd,
      realizedPnlUsd,
      costBasisEth: totalCostEth,
      proceedsEth,
      realizedPnlEth,
      gasFeeUsd: trade.gasFeeUsd,
      netPnlUsd,
      timestamp: trade.timestamp,
    });
  }

  getLots(): ComputedLot[] {
    return this.allLots;
  }

  getPnlEvents(): ComputedPnlEvent[] {
    return this.pnlEvents;
  }

  getOpenLots(token?: string): ComputedLot[] {
    if (token) {
      return (this.lots.get(token) ?? []).filter((l) => l.qtyRemaining.gt(ZERO));
    }
    const result: ComputedLot[] = [];
    for (const queue of this.lots.values()) {
      result.push(...queue.filter((l) => l.qtyRemaining.gt(ZERO)));
    }
    return result;
  }
}

// ── Average Cost Engine ──────────────────────────────────────────────────────

export class AvgCostEngine {
  /**
   * Tracks average cost per token.
   * avgState[token] = { totalQty, totalCostUsd, totalCostEth }
   */
  private avgState: Map<string, { totalQty: Decimal; totalCostUsd: Decimal; totalCostEth: Decimal }> = new Map();
  private pnlEvents: ComputedPnlEvent[] = [];
  private allLots: ComputedLot[] = [];

  processTrade(trade: TradeForAccounting): void {
    if (trade.isBuy) {
      this.addToPool(trade);
    } else {
      this.removeFromPool(trade);
    }
  }

  private addToPool(trade: TradeForAccounting): void {
    const state = this.avgState.get(trade.subjectToken) ?? {
      totalQty: ZERO,
      totalCostUsd: ZERO,
      totalCostEth: ZERO,
    };

    state.totalQty = state.totalQty.plus(trade.qty);
    state.totalCostUsd = state.totalCostUsd.plus(trade.qty.times(trade.priceUsd));
    state.totalCostEth = state.totalCostEth.plus(trade.qty.times(trade.priceEth));
    this.avgState.set(trade.subjectToken, state);

    const avgUsd = state.totalQty.isZero() ? ZERO : state.totalCostUsd.div(state.totalQty);
    const avgEth = state.totalQty.isZero() ? ZERO : state.totalCostEth.div(state.totalQty);

    this.allLots.push({
      tokenAddress: trade.subjectToken,
      tradeId: trade.tradeId,
      method: "AVG",
      qtyOriginal: trade.qty,
      qtyRemaining: trade.qty,
      costBasisUsd: avgUsd,
      costBasisEth: avgEth,
      openedAt: trade.timestamp,
      closedAt: null,
    });
  }

  private removeFromPool(trade: TradeForAccounting): void {
    const state = this.avgState.get(trade.subjectToken);
    if (!state || state.totalQty.isZero()) return;

    const avgCostUsd = state.totalCostUsd.div(state.totalQty);
    const avgCostEth = state.totalCostEth.div(state.totalQty);
    const qtySold = Decimal.min(trade.qty, state.totalQty);

    const totalCostUsd = qtySold.times(avgCostUsd);
    const totalCostEth = qtySold.times(avgCostEth);
    const proceedsUsd = qtySold.times(trade.priceUsd);
    const proceedsEth = qtySold.times(trade.priceEth);
    const realizedPnlUsd = proceedsUsd.minus(totalCostUsd);
    const realizedPnlEth = proceedsEth.minus(totalCostEth);
    const netPnlUsd = realizedPnlUsd.minus(trade.gasFeeUsd);

    state.totalQty = state.totalQty.minus(qtySold);
    state.totalCostUsd = state.totalCostUsd.minus(totalCostUsd);
    state.totalCostEth = state.totalCostEth.minus(totalCostEth);

    this.pnlEvents.push({
      tradeId: trade.tradeId,
      tokenAddress: trade.subjectToken,
      method: "AVG",
      qtySold,
      costBasisUsd: totalCostUsd,
      proceedsUsd,
      realizedPnlUsd,
      costBasisEth: totalCostEth,
      proceedsEth,
      realizedPnlEth,
      gasFeeUsd: trade.gasFeeUsd,
      netPnlUsd,
      timestamp: trade.timestamp,
    });
  }

  getLots(): ComputedLot[] {
    return this.allLots;
  }

  getPnlEvents(): ComputedPnlEvent[] {
    return this.pnlEvents;
  }

  getAvgCost(token: string): { avgCostUsd: Decimal; avgCostEth: Decimal; qty: Decimal } {
    const state = this.avgState.get(token);
    if (!state || state.totalQty.isZero()) {
      return { avgCostUsd: ZERO, avgCostEth: ZERO, qty: ZERO };
    }
    return {
      avgCostUsd: state.totalCostUsd.div(state.totalQty),
      avgCostEth: state.totalCostEth.div(state.totalQty),
      qty: state.totalQty,
    };
  }
}

/** Factory to create the right engine based on method. */
export function createAccountingEngine(method: CostMethod): FifoEngine | AvgCostEngine {
  return method === "FIFO" ? new FifoEngine() : new AvgCostEngine();
}
