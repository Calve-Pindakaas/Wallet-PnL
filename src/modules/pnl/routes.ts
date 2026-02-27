import { Router, Request, Response } from "express";
import { z } from "zod";
import { logger } from "../../logger";
import { PnlEngine } from "./engine";
import type { CostMethod, RecomputeInput, TxInput } from "./types";

const router = Router();
const engine = new PnlEngine();

// ── Validation schemas ───────────────────────────────────────────────────────

const transferSchema = z.object({
  token: z.string(),
  from: z.string(),
  to: z.string(),
  value: z.string(),
});

const txInputSchema = z.object({
  txHash: z.string(),
  blockNumber: z.number().int(),
  timestamp: z.number().int(),
  from: z.string(),
  to: z.string().nullable(),
  value: z.string(),
  gasUsed: z.string(),
  effectiveGasPrice: z.string(),
  status: z.number().int(),
  transfers: z.array(transferSchema),
});

const recomputeSchema = z.object({
  chainId: z.number().int(),
  wallet: z.string(),
  txs: z.array(txInputSchema).min(1),
  tokenDecimals: z.record(z.string(), z.number().int()).optional(),
});

const methodParam = z.enum(["fifo", "avg"]).default("fifo");

// ── POST /recompute ──────────────────────────────────────────────────────────

router.post("/recompute", async (req: Request, res: Response) => {
  try {
    const parsed = recomputeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid input", details: parsed.error.flatten() });
      return;
    }

    const result = await engine.recompute(parsed.data as RecomputeInput);
    logger.info({ result }, "recompute complete");
    res.json({ ok: true, ...result });
  } catch (err: any) {
    logger.error({ err }, "recompute failed");
    res.status(500).json({ error: err.message });
  }
});

// ── GET /summary ─────────────────────────────────────────────────────────────

router.get("/summary", async (req: Request, res: Response) => {
  try {
    const chainId = Number(req.query.chainId);
    const wallet = String(req.query.wallet ?? "");
    const method = methodParam.parse(req.query.method ?? "fifo").toUpperCase() as CostMethod;

    if (!chainId || !wallet) {
      res.status(400).json({ error: "chainId and wallet are required" });
      return;
    }

    const summary = await engine.getSummary(chainId, wallet, method);
    if (!summary) {
      res.status(404).json({ error: "Wallet not found. Run /recompute first." });
      return;
    }

    res.json(summary);
  } catch (err: any) {
    logger.error({ err }, "summary failed");
    res.status(500).json({ error: err.message });
  }
});

// ── GET /tokens ──────────────────────────────────────────────────────────────

router.get("/tokens", async (req: Request, res: Response) => {
  try {
    const chainId = Number(req.query.chainId);
    const wallet = String(req.query.wallet ?? "");
    const method = methodParam.parse(req.query.method ?? "fifo").toUpperCase() as CostMethod;

    if (!chainId || !wallet) {
      res.status(400).json({ error: "chainId and wallet are required" });
      return;
    }

    const summary = await engine.getSummary(chainId, wallet, method);
    if (!summary) {
      res.status(404).json({ error: "Wallet not found" });
      return;
    }

    res.json({ chainId, wallet: wallet.toLowerCase(), method, tokens: summary.tokens });
  } catch (err: any) {
    logger.error({ err }, "tokens failed");
    res.status(500).json({ error: err.message });
  }
});

// ── GET /trades ──────────────────────────────────────────────────────────────

router.get("/trades", async (req: Request, res: Response) => {
  try {
    const chainId = Number(req.query.chainId);
    const wallet = String(req.query.wallet ?? "");
    const limit = Number(req.query.limit ?? 50);

    if (!chainId || !wallet) {
      res.status(400).json({ error: "chainId and wallet are required" });
      return;
    }

    const trades = await engine.getTrades(chainId, wallet, limit);
    res.json({ chainId, wallet: wallet.toLowerCase(), trades });
  } catch (err: any) {
    logger.error({ err }, "trades failed");
    res.status(500).json({ error: err.message });
  }
});

// ── GET /events ──────────────────────────────────────────────────────────────

router.get("/events", async (req: Request, res: Response) => {
  try {
    const chainId = Number(req.query.chainId);
    const wallet = String(req.query.wallet ?? "");
    const token = req.query.token ? String(req.query.token) : undefined;
    const method = req.query.method
      ? (methodParam.parse(req.query.method).toUpperCase() as CostMethod)
      : undefined;

    if (!chainId || !wallet) {
      res.status(400).json({ error: "chainId and wallet are required" });
      return;
    }

    const events = await engine.getPnlEvents(chainId, wallet, token, method);
    res.json({ chainId, wallet: wallet.toLowerCase(), events });
  } catch (err: any) {
    logger.error({ err }, "events failed");
    res.status(500).json({ error: err.message });
  }
});

export { router as pnlRoutes };
