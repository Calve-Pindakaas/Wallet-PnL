import { Decimal } from "../../lib/math";

// ── Input types (what the caller provides) ──────────────────────────────────

export interface TransferLog {
  token: string;
  from: string;
  to: string;
  /** Raw value in smallest unit (e.g. wei for 18-decimal tokens) */
  value: string;
}

export interface TxInput {
  txHash: string;
  blockNumber: number;
  /** Unix epoch seconds */
  timestamp: number;
  from: string;
  to: string | null;
  /** Native value in wei */
  value: string;
  gasUsed: string;
  effectiveGasPrice: string;
  status: number;
  transfers: TransferLog[];
}

export interface RecomputeInput {
  chainId: number;
  wallet: string;
  txs: TxInput[];
  /** Token decimals overrides: { "0xaddr": 18, ... } */
  tokenDecimals?: Record<string, number>;
}

// ── Intermediate computation types ──────────────────────────────────────────

export interface TokenDeltaEntry {
  tokenAddress: string;
  deltaRaw: Decimal;
  deltaHuman: Decimal;
  decimals: number;
}

export type Confidence = "HIGH" | "MED" | "LOW";

export type PriceSource = "STABLECOIN_RATIO" | "WETH_RATIO" | "UNKNOWN";

export interface ReconstructedTrade {
  txHash: string;
  blockNumber: number;
  timestamp: Date;
  /** Token the wallet spent */
  tokenIn: string;
  /** Token the wallet received */
  tokenOut: string;
  /** Human-readable amount spent (positive) */
  amountIn: Decimal;
  /** Human-readable amount received (positive) */
  amountOut: Decimal;
  /** Gas fee in native ETH */
  gasFeeEth: Decimal;
  confidence: Confidence;
  /** true if wallet bought the subject token */
  isBuy: boolean;
  /** The non-quote "interesting" token */
  subjectToken: string;
  /** All net deltas for this tx */
  deltas: TokenDeltaEntry[];
}

export type CostMethod = "FIFO" | "AVG";

// ── Output / summary types ──────────────────────────────────────────────────

export interface TokenPnlSummary {
  tokenAddress: string;
  symbol: string;
  totalBought: string;
  totalSold: string;
  remainingQty: string;
  avgCostBasis: string;
  realizedPnlUsd: string;
  unrealizedPnlUsd: string;
  totalPnlUsd: string;
  tradeCount: number;
}

export interface WalletSummary {
  chainId: number;
  wallet: string;
  method: CostMethod;
  totalRealizedUsd: string;
  totalUnrealizedUsd: string;
  totalGasFeeUsd: string;
  totalNetPnlUsd: string;
  tokenCount: number;
  tradeCount: number;
  winCount: number;
  lossCount: number;
  tokens: TokenPnlSummary[];
}
