import express from "express";
import { config } from "./config";
import { gracefulShutdown } from "./db/client";
import { logger } from "./logger";
import { pnlRoutes } from "./modules/pnl/routes";

const app = express();

app.use(express.json({ limit: "10mb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: process.uptime() });
});

app.use("/api/pnl", pnlRoutes);

const server = app.listen(config.PORT, () => {
  logger.info(`Wallet PnL server running on http://localhost:${config.PORT}`);
  logger.info(`  POST /api/pnl/recompute`);
  logger.info(`  GET  /api/pnl/summary?chainId=&wallet=&method=fifo|avg`);
  logger.info(`  GET  /api/pnl/tokens?chainId=&wallet=&method=`);
  logger.info(`  GET  /api/pnl/trades?chainId=&wallet=&limit=`);
  logger.info(`  GET  /api/pnl/events?chainId=&wallet=&token=&method=`);
});

async function shutdown() {
  logger.info("Shutting down...");
  server.close();
  await gracefulShutdown();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
