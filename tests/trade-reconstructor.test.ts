import { describe, it, expect } from "vitest";
import { computeNetDeltas, reconstructTrades } from "../src/modules/pnl/trade-reconstructor";
import type { TransferLog, TxInput } from "../src/modules/pnl/types";

const WALLET = "0xaaa";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WETH = "0x4200000000000000000000000000000000000006";
const PEPE = "0x00000000000000000000000000000000000def01";
const POOL = "0xpool";

const DECIMALS: Record<string, number> = {
  [USDC]: 6,
  [WETH]: 18,
  [PEPE]: 18,
};

function makeTx(overrides: Partial<TxInput> & { transfers: TransferLog[] }): TxInput {
  return {
    txHash: "0x" + Math.random().toString(16).slice(2),
    blockNumber: 100,
    timestamp: 1700100000,
    from: WALLET,
    to: POOL,
    value: "0",
    gasUsed: "150000",
    effectiveGasPrice: "1000000000",
    status: 1,
    ...overrides,
  };
}

describe("computeNetDeltas", () => {
  it("computes positive delta when wallet receives tokens", () => {
    const transfers: TransferLog[] = [
      { token: PEPE, from: POOL, to: WALLET, value: "1000000000000000000" },
    ];

    const deltas = computeNetDeltas(WALLET, transfers, DECIMALS);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].tokenAddress).toBe(PEPE);
    expect(deltas[0].deltaHuman.toNumber()).toBeCloseTo(1);
  });

  it("computes negative delta when wallet sends tokens", () => {
    const transfers: TransferLog[] = [
      { token: USDC, from: WALLET, to: POOL, value: "100000000" },
    ];

    const deltas = computeNetDeltas(WALLET, transfers, DECIMALS);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].deltaHuman.toNumber()).toBeCloseTo(-100);
  });

  it("nets out multiple transfers of the same token", () => {
    const transfers: TransferLog[] = [
      { token: PEPE, from: POOL, to: WALLET, value: "3000000000000000000" },
      { token: PEPE, from: WALLET, to: POOL, value: "1000000000000000000" },
    ];

    const deltas = computeNetDeltas(WALLET, transfers, DECIMALS);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].deltaHuman.toNumber()).toBeCloseTo(2);
  });

  it("filters out dust amounts", () => {
    const transfers: TransferLog[] = [
      { token: PEPE, from: POOL, to: WALLET, value: "1" },
    ];

    const deltas = computeNetDeltas(WALLET, transfers, DECIMALS);
    expect(deltas).toHaveLength(0);
  });
});

describe("reconstructTrades", () => {
  it("reconstructs a simple USDC → PEPE buy", () => {
    const tx = makeTx({
      transfers: [
        { token: USDC, from: WALLET, to: POOL, value: "100000000" },
        { token: PEPE, from: POOL, to: WALLET, value: "1000000000000000000000000" },
      ],
    });

    const { trades, skippedTxHashes } = reconstructTrades(8453, WALLET, [tx], DECIMALS);

    expect(trades).toHaveLength(1);
    expect(skippedTxHashes).toHaveLength(0);

    const trade = trades[0];
    expect(trade.isBuy).toBe(true);
    expect(trade.confidence).toBe("HIGH");
    expect(trade.tokenIn).toBe(USDC);
    expect(trade.tokenOut).toBe(PEPE);
    expect(trade.subjectToken).toBe(PEPE);
    expect(trade.amountIn.toNumber()).toBeCloseTo(100);
    expect(trade.amountOut.toNumber()).toBeCloseTo(1_000_000);
  });

  it("reconstructs a PEPE → USDC sell", () => {
    const tx = makeTx({
      transfers: [
        { token: PEPE, from: WALLET, to: POOL, value: "500000000000000000000000" },
        { token: USDC, from: POOL, to: WALLET, value: "200000000" },
      ],
    });

    const { trades } = reconstructTrades(8453, WALLET, [tx], DECIMALS);

    expect(trades).toHaveLength(1);
    const trade = trades[0];
    expect(trade.isBuy).toBe(false);
    expect(trade.subjectToken).toBe(PEPE);
    expect(trade.tokenIn).toBe(PEPE);
    expect(trade.tokenOut).toBe(USDC);
  });

  it("reconstructs a WETH → PEPE buy", () => {
    const tx = makeTx({
      transfers: [
        { token: WETH, from: WALLET, to: POOL, value: "50000000000000000" },
        { token: PEPE, from: POOL, to: WALLET, value: "500000000000000000000000" },
      ],
    });

    const { trades } = reconstructTrades(8453, WALLET, [tx], DECIMALS);

    expect(trades).toHaveLength(1);
    expect(trades[0].isBuy).toBe(true);
    expect(trades[0].subjectToken).toBe(PEPE);
  });

  it("skips txs with no transfers (plain ETH send)", () => {
    const tx = makeTx({ transfers: [] });
    const { trades, skippedTxHashes } = reconstructTrades(8453, WALLET, [tx], DECIMALS);

    expect(trades).toHaveLength(0);
    expect(skippedTxHashes).toHaveLength(1);
  });

  it("skips reverted txs", () => {
    const tx = makeTx({
      status: 0,
      transfers: [
        { token: USDC, from: WALLET, to: POOL, value: "100000000" },
        { token: PEPE, from: POOL, to: WALLET, value: "1000000000000000000000000" },
      ],
    });

    const { trades, skippedTxHashes } = reconstructTrades(8453, WALLET, [tx], DECIMALS);
    expect(trades).toHaveLength(0);
    expect(skippedTxHashes).toHaveLength(1);
  });

  it("assigns MED confidence for multi-token swaps", () => {
    const EXTRA = "0xextratoken";
    const tx = makeTx({
      transfers: [
        { token: USDC, from: WALLET, to: POOL, value: "100000000" },
        { token: PEPE, from: POOL, to: WALLET, value: "1000000000000000000000000" },
        { token: EXTRA, from: POOL, to: WALLET, value: "5000000000000000000" },
      ],
    });

    const { trades } = reconstructTrades(8453, WALLET, [tx], DECIMALS);
    expect(trades).toHaveLength(1);
    expect(trades[0].confidence).toBe("MED");
  });

  it("calculates gas fee correctly", () => {
    const tx = makeTx({
      gasUsed: "200000",
      effectiveGasPrice: "2000000000",
      transfers: [
        { token: USDC, from: WALLET, to: POOL, value: "100000000" },
        { token: PEPE, from: POOL, to: WALLET, value: "1000000000000000000000000" },
      ],
    });

    const { trades } = reconstructTrades(8453, WALLET, [tx], DECIMALS);
    // 200000 * 2e9 = 4e14 wei = 0.0004 ETH
    expect(trades[0].gasFeeEth.toNumber()).toBeCloseTo(0.0004);
  });
});
