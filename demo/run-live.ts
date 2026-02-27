import "dotenv/config";
import { prisma } from "../src/db/client";
import { PnlEngine } from "../src/modules/pnl/engine";
import type { RecomputeInput, TxInput, TransferLog } from "../src/modules/pnl/types";

// ── Config ───────────────────────────────────────────────────────────────────

const RPC_URLS: Record<number, string> = {
  1: process.env.ETH_RPC_URL ?? "",
  8453: process.env.BASE_RPC_URL ?? "",
};

const CHAIN_NAMES: Record<number, string> = { 1: "Ethereum", 8453: "Base" };

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const MAX_TXS = 200;
const BATCH_SIZE = 10;

// ── JSON-RPC helpers ─────────────────────────────────────────────────────────

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json: any = await res.json();
  if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`);
  return json.result;
}

async function rpcBatch(url: string, calls: { method: string; params: unknown[] }[]): Promise<any[]> {
  if (calls.length === 0) return [];
  const body = calls.map((c, i) => ({ jsonrpc: "2.0", id: i, method: c.method, params: c.params }));
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json: any[] = await res.json();
  return json.sort((a, b) => a.id - b.id).map((r) => r.result);
}

// ── Alchemy asset transfer fetcher (handles pagination) ──────────────────────

interface AlchemyTransfer {
  uniqueId: string;
  hash: string;
  blockNum: string;
  from: string;
  to: string;
  value: number | null;
  asset: string | null;
  category: string;
  rawContract: { value: string | null; address: string | null; decimal: string | null };
  metadata: { blockTimestamp: string };
}

async function fetchAssetTransfers(
  rpcUrl: string,
  wallet: string,
  direction: "from" | "to",
): Promise<AlchemyTransfer[]> {
  const all: AlchemyTransfer[] = [];
  let pageKey: string | undefined;
  const param: any = {
    fromBlock: "0x0",
    toBlock: "latest",
    category: ["erc20"],
    maxCount: "0x3e8",
    withMetadata: true,
    excludeZeroValue: true,
  };

  if (direction === "from") param.fromAddress = wallet;
  else param.toAddress = wallet;

  do {
    if (pageKey) param.pageKey = pageKey;
    const result = await rpc(rpcUrl, "alchemy_getAssetTransfers", [param]);
    all.push(...(result.transfers ?? []));
    pageKey = result.pageKey;
  } while (pageKey);

  return all;
}

// ── Fetch full receipts in batches ───────────────────────────────────────────

interface ReceiptData {
  gasUsed: string;
  effectiveGasPrice: string;
  status: number;
  from: string;
  to: string | null;
  value: string;
  blockNumber: number;
  timestamp: number;
  transfers: TransferLog[];
}

async function fetchReceiptsAndLogs(
  rpcUrl: string,
  txHashes: string[],
  wallet: string,
): Promise<Map<string, ReceiptData>> {
  const result = new Map<string, ReceiptData>();

  for (let i = 0; i < txHashes.length; i += BATCH_SIZE) {
    const batch = txHashes.slice(i, i + BATCH_SIZE);
    const calls = batch.flatMap((hash) => [
      { method: "eth_getTransactionByHash", params: [hash] },
      { method: "eth_getTransactionReceipt", params: [hash] },
    ]);

    const responses = await rpcBatch(rpcUrl, calls);

    for (let j = 0; j < batch.length; j++) {
      const tx = responses[j * 2];
      const receipt = responses[j * 2 + 1];
      if (!tx || !receipt) continue;

      const transfers: TransferLog[] = [];
      for (const log of receipt.logs ?? []) {
        if (
          log.topics?.[0] === TRANSFER_TOPIC &&
          log.topics.length === 3 &&
          log.data &&
          log.data !== "0x"
        ) {
          const from = "0x" + log.topics[1].slice(26);
          const to = "0x" + log.topics[2].slice(26);
          const value = BigInt(log.data).toString();

          const fromLower = from.toLowerCase();
          const toLower = to.toLowerCase();
          const walletLower = wallet.toLowerCase();

          if (fromLower === walletLower || toLower === walletLower) {
            transfers.push({ token: log.address, from, to, value });
          }
        }
      }

      result.set(batch[j], {
        gasUsed: BigInt(receipt.gasUsed).toString(),
        effectiveGasPrice: BigInt(receipt.effectiveGasPrice ?? tx.gasPrice ?? "0x0").toString(),
        status: parseInt(receipt.status, 16),
        from: tx.from,
        to: tx.to,
        value: BigInt(tx.value).toString(),
        blockNumber: parseInt(receipt.blockNumber, 16),
        timestamp: 0, // filled below
        transfers,
      });
    }

    if (i + BATCH_SIZE < txHashes.length) {
      await sleep(200);
    }
  }

  return result;
}

// ── Fetch block timestamps in batches ────────────────────────────────────────

async function fetchBlockTimestamps(
  rpcUrl: string,
  blockNumbers: number[],
): Promise<Map<number, number>> {
  const unique = [...new Set(blockNumbers)];
  const result = new Map<number, number>();

  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const batch = unique.slice(i, i + BATCH_SIZE);
    const calls = batch.map((bn) => ({
      method: "eth_getBlockByNumber",
      params: ["0x" + bn.toString(16), false],
    }));

    const responses = await rpcBatch(rpcUrl, calls);

    for (let j = 0; j < batch.length; j++) {
      if (responses[j]?.timestamp) {
        result.set(batch[j], parseInt(responses[j].timestamp, 16));
      }
    }

    if (i + BATCH_SIZE < unique.length) {
      await sleep(200);
    }
  }

  return result;
}

// ── Fetch token decimals on-chain ────────────────────────────────────────────

const DECIMALS_SELECTOR = "0x313ce567"; // decimals()
const SYMBOL_SELECTOR = "0x95d89b41"; // symbol()
const NAME_SELECTOR = "0x06fdde03"; // name()

async function fetchTokenMetadata(
  rpcUrl: string,
  chainId: number,
  tokenAddresses: string[],
): Promise<Record<string, { decimals: number; symbol: string; name: string }>> {
  const result: Record<string, { decimals: number; symbol: string; name: string }> = {};

  for (let i = 0; i < tokenAddresses.length; i += BATCH_SIZE) {
    const batch = tokenAddresses.slice(i, i + BATCH_SIZE);
    const calls = batch.flatMap((addr) => [
      { method: "eth_call", params: [{ to: addr, data: DECIMALS_SELECTOR }, "latest"] },
      { method: "eth_call", params: [{ to: addr, data: SYMBOL_SELECTOR }, "latest"] },
    ]);

    const responses = await rpcBatch(rpcUrl, calls);

    for (let j = 0; j < batch.length; j++) {
      const decResult = responses[j * 2];
      const symResult = responses[j * 2 + 1];

      let decimals = 18;
      if (decResult && decResult !== "0x" && decResult.length > 2) {
        try { decimals = parseInt(decResult, 16); } catch { /* default 18 */ }
      }

      let symbol = "???";
      if (symResult && symResult !== "0x" && symResult.length > 2) {
        try { symbol = decodeAbiString(symResult); } catch { /* keep ??? */ }
      }

      result[batch[j].toLowerCase()] = { decimals, symbol, name: symbol };
    }

    if (i + BATCH_SIZE < tokenAddresses.length) {
      await sleep(200);
    }
  }

  return result;
}

/** Decode ABI-encoded string (handles both dynamic string and bytes32 formats). */
function decodeAbiString(hex: string): string {
  const data = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (data.length < 64) return "???";

  // Try dynamic string: offset at word 0, length at word 1, data at word 2+
  const offset = parseInt(data.slice(0, 64), 16);
  if (offset === 32 && data.length >= 128) {
    const len = parseInt(data.slice(64, 128), 16);
    if (len > 0 && len < 100 && data.length >= 128 + len * 2) {
      const bytes = Buffer.from(data.slice(128, 128 + len * 2), "hex");
      const str = bytes.toString("utf8").replace(/\0/g, "");
      if (str.length > 0) return str;
    }
  }

  // Fallback: treat as bytes32
  const bytes = Buffer.from(data.slice(0, 64), "hex");
  return bytes.toString("utf8").replace(/\0/g, "").trim() || "???";
}

// ── Utilities ────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const wallet = process.argv[2];
  const chainId = Number(process.argv[3] || 8453);

  if (!wallet) {
    console.error("Usage: npm run demo:live -- <wallet_address> [chainId]");
    console.error("  chainId defaults to 8453 (Base). Use 1 for Ethereum.");
    process.exit(1);
  }

  const rpcUrl = RPC_URLS[chainId];
  if (!rpcUrl) {
    console.error(`No RPC URL configured for chainId ${chainId}. Add it to .env`);
    process.exit(1);
  }

  const chainName = CHAIN_NAMES[chainId] ?? `Chain ${chainId}`;

  console.log("═══════════════════════════════════════════════════");
  console.log("  Wallet PnL Calculator — Live Analysis");
  console.log("═══════════════════════════════════════════════════\n");
  console.log(`  Chain:  ${chainName} (${chainId})`);
  console.log(`  Wallet: ${wallet}`);
  console.log(`  RPC:    ${rpcUrl.replace(/\/v2\/.*/, "/v2/***")}\n`);

  // 1. Fetch all ERC-20 transfers involving this wallet
  console.log("  [1/6] Fetching outgoing ERC-20 transfers...");
  const outgoing = await fetchAssetTransfers(rpcUrl, wallet, "from");
  console.log(`         Found ${outgoing.length} outgoing transfers`);

  console.log("  [2/6] Fetching incoming ERC-20 transfers...");
  const incoming = await fetchAssetTransfers(rpcUrl, wallet, "to");
  console.log(`         Found ${incoming.length} incoming transfers`);

  // 2. Deduplicate and group by txHash
  const seen = new Set<string>();
  const allTransfers: AlchemyTransfer[] = [];
  for (const t of [...outgoing, ...incoming]) {
    if (!seen.has(t.uniqueId)) {
      seen.add(t.uniqueId);
      allTransfers.push(t);
    }
  }

  const txHashSet = new Set(allTransfers.map((t) => t.hash));
  const txHashes = [...txHashSet].slice(0, MAX_TXS);

  console.log(`\n         ${allTransfers.length} unique transfers across ${txHashSet.size} txs`);
  if (txHashSet.size > MAX_TXS) {
    console.log(`         (capped to newest ${MAX_TXS} txs)`);
  }

  if (txHashes.length === 0) {
    console.log("\n  No ERC-20 transfers found for this wallet on this chain.");
    await prisma.$disconnect();
    return;
  }

  // 3. Fetch receipts + parse Transfer logs from each tx
  console.log(`\n  [3/6] Fetching ${txHashes.length} receipts + logs...`);
  const receipts = await fetchReceiptsAndLogs(rpcUrl, txHashes, wallet);
  console.log(`         Got ${receipts.size} receipts`);

  // 4. Fetch block timestamps
  const blockNumbers = [...receipts.values()].map((r) => r.blockNumber);
  console.log(`  [4/6] Fetching ${new Set(blockNumbers).size} block timestamps...`);
  const timestamps = await fetchBlockTimestamps(rpcUrl, blockNumbers);

  // Fill timestamps into receipts
  for (const [hash, data] of receipts) {
    data.timestamp = timestamps.get(data.blockNumber) ?? 0;
  }

  // 5. Discover unique tokens and fetch metadata
  const tokenSet = new Set<string>();
  for (const data of receipts.values()) {
    for (const t of data.transfers) {
      tokenSet.add(t.token.toLowerCase());
    }
  }
  const tokenAddrs = [...tokenSet];
  console.log(`  [5/6] Fetching metadata for ${tokenAddrs.length} tokens...`);
  const tokenMeta = await fetchTokenMetadata(rpcUrl, chainId, tokenAddrs);

  // Seed token metadata into DB
  for (const [addr, meta] of Object.entries(tokenMeta)) {
    await prisma.tokenMetadata.upsert({
      where: { chainId_address: { chainId, address: addr } },
      create: { chainId, address: addr, symbol: meta.symbol, name: meta.name, decimals: meta.decimals },
      update: { symbol: meta.symbol, name: meta.name, decimals: meta.decimals },
    });
  }

  // Build token decimals map
  const tokenDecimals: Record<string, number> = {};
  for (const [addr, meta] of Object.entries(tokenMeta)) {
    tokenDecimals[addr] = meta.decimals;
  }

  // 6. Build TxInput array
  const txInputs: TxInput[] = [];
  for (const txHash of txHashes) {
    const data = receipts.get(txHash);
    if (!data || data.status !== 1 || data.transfers.length === 0) continue;

    txInputs.push({
      txHash,
      blockNumber: data.blockNumber,
      timestamp: data.timestamp,
      from: data.from,
      to: data.to,
      value: data.value,
      gasUsed: data.gasUsed,
      effectiveGasPrice: data.effectiveGasPrice,
      status: data.status,
      transfers: data.transfers,
    });
  }

  console.log(`\n  [6/6] Running PnL engine on ${txInputs.length} swap txs...\n`);

  // 7. Run recompute
  const engine = new PnlEngine();
  const result = await engine.recompute({ chainId, wallet, txs: txInputs, tokenDecimals });

  console.log("  Recompute result:");
  console.log(`    Trades:     ${result.tradesCreated}`);
  console.log(`    Skipped:    ${result.skippedTxs}`);
  console.log(`    Lots FIFO:  ${result.lotsFifo}`);
  console.log(`    Lots AVG:   ${result.lotsAvg}`);
  console.log(`    PnL FIFO:   ${result.pnlEventsFifo}`);
  console.log(`    PnL AVG:    ${result.pnlEventsAvg}`);

  // 8. Print FIFO summary
  console.log("\n──────────────── FIFO SUMMARY ────────────────\n");
  const fifoSummary = await engine.getSummary(chainId, wallet, "FIFO");
  if (fifoSummary) {
    console.log(`  Realized PnL:   $${fmt(fifoSummary.totalRealizedUsd)}`);
    console.log(`  Unrealized PnL: $${fmt(fifoSummary.totalUnrealizedUsd)}`);
    console.log(`  Gas Fees:       $${fmt(fifoSummary.totalGasFeeUsd)}`);
    console.log(`  Net PnL:        $${fmt(fifoSummary.totalNetPnlUsd)}`);
    console.log(`  Tokens traded:  ${fifoSummary.tokenCount}`);
    console.log(`  Trades:         ${fifoSummary.tradeCount}`);
    console.log(`  Wins/Losses:    ${fifoSummary.winCount}W / ${fifoSummary.lossCount}L`);

    if (fifoSummary.tokens.length > 0) {
      console.log("\n  Per-token breakdown:");
      console.log("  ┌────────────┬──────────────┬──────────────┬──────────────┬────────┐");
      console.log("  │ Token      │ Realized     │ Unrealized   │ Total PnL    │ Trades │");
      console.log("  ├────────────┼──────────────┼──────────────┼──────────────┼────────┤");
      for (const t of fifoSummary.tokens.sort((a, b) => parseFloat(b.totalPnlUsd) - parseFloat(a.totalPnlUsd))) {
        const sym = t.symbol.slice(0, 10).padEnd(10);
        const real = ("$" + fmt(t.realizedPnlUsd)).padStart(12);
        const unreal = ("$" + fmt(t.unrealizedPnlUsd)).padStart(12);
        const total = ("$" + fmt(t.totalPnlUsd)).padStart(12);
        const trades = String(t.tradeCount).padStart(6);
        console.log(`  │ ${sym} │ ${real} │ ${unreal} │ ${total} │ ${trades} │`);
      }
      console.log("  └────────────┴──────────────┴──────────────┴──────────────┴────────┘");
    }
  }

  // 9. Print recent trades
  console.log("\n──────────────── RECENT TRADES (last 20) ────────────────\n");
  const trades = await engine.getTrades(chainId, wallet, 20);
  for (const t of trades) {
    const dir = t.isBuy ? "BUY " : "SELL";
    const token = tokenMeta[t.subjectToken]?.symbol ?? t.subjectToken.slice(0, 10);
    const price = t.priceUsd ? `$${fmt(t.priceUsd)}` : "???";
    const gas = t.gasFeeUsd ? `$${fmt(t.gasFeeUsd)}` : "???";
    const date = t.timestamp.toISOString().slice(0, 10);
    console.log(`  ${date}  ${dir}  ${token.padEnd(10)}  price=${price}  gas=${gas}  conf=${t.confidence}  src=${t.priceSource}`);
  }

  console.log("\n═══════════════════════════════════════════════════");
  console.log("  Live analysis complete.");
  console.log("═══════════════════════════════════════════════════\n");

  await prisma.$disconnect();
}

/** Format a decimal string to 2-4 significant digits for display. */
function fmt(val: string): string {
  const n = parseFloat(val);
  if (isNaN(n)) return val;
  if (Math.abs(n) >= 100) return n.toFixed(2);
  if (Math.abs(n) >= 1) return n.toFixed(4);
  if (Math.abs(n) >= 0.0001) return n.toFixed(6);
  return n.toExponential(3);
}

main().catch(async (err) => {
  console.error("\nLive analysis failed:", err);
  await prisma.$disconnect();
  process.exit(1);
});
