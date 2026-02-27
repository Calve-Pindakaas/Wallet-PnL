import { describe, it, expect } from "vitest";
import { Decimal } from "../src/lib/math";
import { AvgCostEngine, FifoEngine, type TradeForAccounting } from "../src/modules/pnl/accounting";

const TOKEN = "0xpepe";
const ZERO_GAS = new Decimal(0);

function buyTrade(id: number, qty: number, priceUsd: number, gasFeeUsd = 0): TradeForAccounting {
  return {
    tradeId: id,
    timestamp: new Date(1700100000000 + id * 100000),
    subjectToken: TOKEN,
    isBuy: true,
    qty: new Decimal(qty),
    priceUsd: new Decimal(priceUsd),
    priceEth: new Decimal(priceUsd).div(3000),
    gasFeeUsd: new Decimal(gasFeeUsd),
  };
}

function sellTrade(id: number, qty: number, priceUsd: number, gasFeeUsd = 0): TradeForAccounting {
  return {
    tradeId: id,
    timestamp: new Date(1700100000000 + id * 100000),
    subjectToken: TOKEN,
    isBuy: false,
    qty: new Decimal(qty),
    priceUsd: new Decimal(priceUsd),
    priceEth: new Decimal(priceUsd).div(3000),
    gasFeeUsd: new Decimal(gasFeeUsd),
  };
}

describe("FifoEngine", () => {
  it("creates a lot on buy", () => {
    const engine = new FifoEngine();
    engine.processTrade(buyTrade(1, 100, 10));

    const lots = engine.getLots();
    expect(lots).toHaveLength(1);
    expect(lots[0].qtyOriginal.toNumber()).toBe(100);
    expect(lots[0].qtyRemaining.toNumber()).toBe(100);
    expect(lots[0].costBasisUsd.toNumber()).toBe(10);
  });

  it("consumes oldest lot first on sell (FIFO)", () => {
    const engine = new FifoEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(buyTrade(2, 100, 20));
    engine.processTrade(sellTrade(3, 150, 25));

    const events = engine.getPnlEvents();
    expect(events).toHaveLength(1);

    const evt = events[0];
    // Sells 100 @ cost=$10 + 50 @ cost=$20 = $1000 + $1000 = $2000 cost
    // Proceeds = 150 * $25 = $3750
    // Realized PnL = $3750 - $2000 = $1750
    expect(evt.qtySold.toNumber()).toBe(150);
    expect(evt.costBasisUsd.toNumber()).toBe(2000);
    expect(evt.proceedsUsd.toNumber()).toBe(3750);
    expect(evt.realizedPnlUsd.toNumber()).toBe(1750);
  });

  it("handles partial lot consumption", () => {
    const engine = new FifoEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(sellTrade(2, 40, 15));

    const lots = engine.getOpenLots();
    expect(lots).toHaveLength(1);
    expect(lots[0].qtyRemaining.toNumber()).toBe(60);

    const events = engine.getPnlEvents();
    expect(events[0].qtySold.toNumber()).toBe(40);
    // Cost = 40 * 10 = 400, proceeds = 40 * 15 = 600, PnL = 200
    expect(events[0].realizedPnlUsd.toNumber()).toBe(200);
  });

  it("handles sell with no lots (no PnL event created)", () => {
    const engine = new FifoEngine();
    engine.processTrade(sellTrade(1, 50, 10));

    const events = engine.getPnlEvents();
    expect(events).toHaveLength(0);
  });

  it("subtracts gas from net PnL", () => {
    const engine = new FifoEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(sellTrade(2, 100, 15, 5));

    const evt = engine.getPnlEvents()[0];
    // Realized = 100*(15-10) = 500
    // Gas = 5
    // Net = 495
    expect(evt.realizedPnlUsd.toNumber()).toBe(500);
    expect(evt.gasFeeUsd.toNumber()).toBe(5);
    expect(evt.netPnlUsd.toNumber()).toBe(495);
  });

  it("handles multiple buy-sell cycles", () => {
    const engine = new FifoEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(sellTrade(2, 100, 20));
    engine.processTrade(buyTrade(3, 200, 15));
    engine.processTrade(sellTrade(4, 200, 5));

    const events = engine.getPnlEvents();
    expect(events).toHaveLength(2);
    // First sell: buy@10, sell@20 → PnL = 100*10 = $1000
    expect(events[0].realizedPnlUsd.toNumber()).toBe(1000);
    // Second sell: buy@15, sell@5 → PnL = 200*(-10) = -$2000
    expect(events[1].realizedPnlUsd.toNumber()).toBe(-2000);
  });
});

describe("AvgCostEngine", () => {
  it("creates a lot on buy", () => {
    const engine = new AvgCostEngine();
    engine.processTrade(buyTrade(1, 100, 10));

    const lots = engine.getLots();
    expect(lots).toHaveLength(1);
    expect(lots[0].costBasisUsd.toNumber()).toBe(10);
  });

  it("averages cost basis across multiple buys", () => {
    const engine = new AvgCostEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(buyTrade(2, 100, 20));

    const avg = engine.getAvgCost(TOKEN);
    // (100*10 + 100*20) / 200 = 3000/200 = 15
    expect(avg.avgCostUsd.toNumber()).toBe(15);
    expect(avg.qty.toNumber()).toBe(200);
  });

  it("computes realized PnL using avg cost", () => {
    const engine = new AvgCostEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(buyTrade(2, 100, 20));
    engine.processTrade(sellTrade(3, 150, 25));

    const events = engine.getPnlEvents();
    expect(events).toHaveLength(1);

    const evt = events[0];
    // Avg cost = 15, sell 150 @ 25
    // Cost = 150 * 15 = 2250
    // Proceeds = 150 * 25 = 3750
    // Realized = 1500
    expect(evt.qtySold.toNumber()).toBe(150);
    expect(evt.costBasisUsd.toNumber()).toBe(2250);
    expect(evt.proceedsUsd.toNumber()).toBe(3750);
    expect(evt.realizedPnlUsd.toNumber()).toBe(1500);
  });

  it("updates running average after partial sell", () => {
    const engine = new AvgCostEngine();
    engine.processTrade(buyTrade(1, 100, 10));
    engine.processTrade(buyTrade(2, 100, 30));
    // Avg = (1000 + 3000) / 200 = 20
    engine.processTrade(sellTrade(3, 50, 25));
    // Remaining: 150 tokens, cost pool = 4000 - 50*20 = 3000

    const avg = engine.getAvgCost(TOKEN);
    expect(avg.qty.toNumber()).toBe(150);
    expect(avg.avgCostUsd.toNumber()).toBe(20);
  });
});
