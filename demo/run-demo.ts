import "dotenv/config";
import * as fs from "fs";
import * as path from "path";
import { prisma } from "../src/db/client";
import { PnlEngine } from "../src/modules/pnl/engine";
import type { RecomputeInput } from "../src/modules/pnl/types";

async function main() {
  console.log("═══════════════════════════════════════════════════");
  console.log("  Wallet PnL Calculator — Demo");
  console.log("═══════════════════════════════════════════════════\n");

  // 1. Load sample data
  const samplePath = path.resolve(__dirname, "sample-txs.json");
  const raw = fs.readFileSync(samplePath, "utf-8");
  const input: RecomputeInput = JSON.parse(raw);

  console.log(`Chain:  ${input.chainId} (Base)`);
  console.log(`Wallet: ${input.wallet}`);
  console.log(`Txs:    ${input.txs.length}\n`);

  // 2. Seed token metadata
  await prisma.tokenMetadata.upsert({
    where: { chainId_address: { chainId: 8453, address: "0x00000000000000000000000000000000000def01" } },
    create: { chainId: 8453, address: "0x00000000000000000000000000000000000def01", symbol: "PEPE", name: "Pepe", decimals: 18 },
    update: { symbol: "PEPE", name: "Pepe" },
  });
  await prisma.tokenMetadata.upsert({
    where: { chainId_address: { chainId: 8453, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" } },
    create: { chainId: 8453, address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", symbol: "USDC", name: "USD Coin", decimals: 6 },
    update: { symbol: "USDC", name: "USD Coin" },
  });
  await prisma.tokenMetadata.upsert({
    where: { chainId_address: { chainId: 8453, address: "0x4200000000000000000000000000000000000006" } },
    create: { chainId: 8453, address: "0x4200000000000000000000000000000000000006", symbol: "WETH", name: "Wrapped Ether", decimals: 18 },
    update: { symbol: "WETH", name: "Wrapped Ether" },
  });

  // 3. Run recompute
  const engine = new PnlEngine();
  console.log("Running recompute...\n");
  const result = await engine.recompute(input);
  console.log("Recompute result:");
  console.log(JSON.stringify(result, null, 2));

  // 4. Print FIFO summary
  console.log("\n──────────────── FIFO SUMMARY ────────────────\n");
  const fifoSummary = await engine.getSummary(input.chainId, input.wallet, "FIFO");
  console.log(JSON.stringify(fifoSummary, null, 2));

  // 5. Print AVG summary
  console.log("\n──────────────── AVG COST SUMMARY ────────────────\n");
  const avgSummary = await engine.getSummary(input.chainId, input.wallet, "AVG");
  console.log(JSON.stringify(avgSummary, null, 2));

  // 6. Print trades
  console.log("\n──────────────── TRADES ────────────────\n");
  const trades = await engine.getTrades(input.chainId, input.wallet);
  for (const t of trades) {
    const dir = t.isBuy ? "BUY " : "SELL";
    console.log(
      `  ${dir}  ${t.subjectToken.slice(0, 10)}...  ` +
      `in=${t.amountIn}  out=${t.amountOut}  ` +
      `price=$${t.priceUsd}  gas=$${t.gasFeeUsd}  ` +
      `conf=${t.confidence}  src=${t.priceSource}`,
    );
  }

  // 7. Print PnL events (FIFO)
  console.log("\n──────────────── PNL EVENTS (FIFO) ────────────────\n");
  const events = await engine.getPnlEvents(input.chainId, input.wallet, undefined, "FIFO");
  for (const e of events) {
    console.log(
      `  ${e.tokenAddress.slice(0, 10)}...  ` +
      `sold=${e.qtySold}  cost=$${e.costBasisUsd}  proceeds=$${e.proceedsUsd}  ` +
      `realized=$${e.realizedPnlUsd}  gas=$${e.gasFeeUsd}  net=$${e.netPnlUsd}`,
    );
  }

  console.log("\n═══════════════════════════════════════════════════");
  console.log("  Demo complete.");
  console.log("═══════════════════════════════════════════════════\n");

  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("Demo failed:", err);
  await prisma.$disconnect();
  process.exit(1);
});
