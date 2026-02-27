# Wallet PnL Calculator

Trade reconstruction, pricing, and FIFO/AVG profitability engine for EVM DEX traders.

Supports **Ethereum (1)** and **Base (8453)**.

## Architecture

```
POST /api/pnl/recompute { chainId, wallet, txs }
         │
         ▼
  ┌──────────────┐     ┌────────────┐     ┌───────────────┐
  │ Trade Recon. │ ──▶ │  Pricing   │ ──▶ │  Accounting   │
  │  net deltas  │     │ USDC ratio │     │  FIFO / AVG   │
  │  swap pairs  │     │ WETH ratio │     │  lots + PnL   │
  └──────────────┘     └────────────┘     └───────────────┘
         │                                        │
         ▼                                        ▼
  ┌──────────────┐                        ┌───────────────┐
  │   SQLite DB  │ ◀─────────────────────│   Snapshot     │
  │  via Prisma  │                        │  per wallet   │
  └──────────────┘                        └───────────────┘
```

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Copy env and configure
cp .env.example .env

# 3. Generate Prisma client & push schema
npx prisma generate
npx prisma db push

# 4. Run the demo (seeds data + computes PnL)
npm run demo

# 5. Start the API server
npm run dev
```

## API Endpoints

### POST `/api/pnl/recompute`

Idempotent recompute of deltas, trades, lots, PnL events, and snapshots.

```bash
curl -X POST http://localhost:3001/api/pnl/recompute \
  -H 'Content-Type: application/json' \
  -d @demo/sample-txs.json
```

**Request body:**

```json
{
  "chainId": 8453,
  "wallet": "0xDe1a0227b4b5F6E26B0FcBf77d2B513942E3c4C0",
  "tokenDecimals": { "0x...": 18 },
  "txs": [
    {
      "txHash": "0x...",
      "blockNumber": 5000001,
      "timestamp": 1700100000,
      "from": "0x...",
      "to": "0x...",
      "value": "0",
      "gasUsed": "150000",
      "effectiveGasPrice": "1000000000",
      "status": 1,
      "transfers": [
        { "token": "0xUSDC", "from": "0xwallet", "to": "0xpool", "value": "100000000" },
        { "token": "0xPEPE", "from": "0xpool", "to": "0xwallet", "value": "1000000000000000000000000" }
      ]
    }
  ]
}
```

### GET `/api/pnl/summary`

```bash
curl "http://localhost:3001/api/pnl/summary?chainId=8453&wallet=0xDe1a...&method=fifo"
```

### GET `/api/pnl/tokens`

Per-token PnL breakdown.

```bash
curl "http://localhost:3001/api/pnl/tokens?chainId=8453&wallet=0xDe1a...&method=fifo"
```

### GET `/api/pnl/trades`

```bash
curl "http://localhost:3001/api/pnl/trades?chainId=8453&wallet=0xDe1a...&limit=20"
```

### GET `/api/pnl/events`

```bash
curl "http://localhost:3001/api/pnl/events?chainId=8453&wallet=0xDe1a...&token=0x...&method=fifo"
```

## Project Structure

```
├── prisma/schema.prisma          # 9 models: Wallet, RawTransaction, TokenMetadata,
│                                 #   TokenDelta, Trade, Lot, PnlEvent, WalletSnapshot, PriceCache
├── src/
│   ├── server.ts                 # Express entry point
│   ├── config.ts                 # Env validation (Zod)
│   ├── logger.ts                 # Pino structured logging
│   ├── db/client.ts              # Prisma client singleton
│   ├── lib/math.ts               # Decimal.js helpers, wei conversion
│   └── modules/
│       ├── chain/
│       │   ├── types.ts          # ChainConfig, StablecoinDef
│       │   └── config.ts         # ETH/Base chain configs, stablecoin lists, WETH addresses
│       └── pnl/
│           ├── types.ts          # Input/output types for the pipeline
│           ├── trade-reconstructor.ts  # Net-delta computation, swap pair identification
│           ├── pricing.ts        # Price resolver (stablecoin ratio, WETH ratio, ETH/USD stub)
│           ├── accounting.ts     # FIFO + Average cost engines (lot management, PnL events)
│           ├── engine.ts         # Orchestrator: recompute pipeline + query helpers
│           └── routes.ts         # Express routes with Zod validation
├── demo/
│   ├── sample-txs.json           # 4 sample transactions (2 buys, 1 sell, 1 transfer)
│   ├── eth-usd-prices.json       # Historical ETH/USD stub prices
│   └── run-demo.ts               # Seeds DB + runs recompute + prints results
├── tests/
│   ├── trade-reconstructor.test.ts  # 8 tests for delta computation + trade reconstruction
│   └── accounting.test.ts           # 9 tests for FIFO + AVG lot engines
```

## How It Works

### Trade Reconstruction

1. For each tx, compute **net token deltas** by summing all `Transfer` logs where `from=wallet` (negative) or `to=wallet` (positive).
2. Filter dust amounts below threshold.
3. Identify **tokenIn** (most negative delta = what wallet spent) and **tokenOut** (most positive delta = what wallet received).
4. Assign **confidence**: HIGH (exactly 1 in + 1 out), MED (2 each), LOW (3+).
5. Classify **buy vs sell** based on which side is a quote asset (stablecoin or WETH).

### Pricing

Priority order:
1. **Stablecoin ratio**: if one side is USDC/USDT/DAI, price = stablecoin_amount / subject_amount.
2. **WETH ratio**: if one side is WETH, price_eth = weth_amount / subject_amount, then multiply by ETH/USD.
3. **UNKNOWN**: neither side is a recognized quote asset.

ETH/USD historical prices come from a pluggable `EthUsdProvider` interface. The default reads from `demo/eth-usd-prices.json`.

### PnL Accounting

- **FIFO**: sells consume the oldest open lots first.
- **AVG**: sells use the running weighted average cost basis.
- Gas fees are subtracted from realized PnL per trade to produce `netPnlUsd`.
- Unrealized PnL uses the last cached price for tokens with open lots.

## Switching to Postgres

1. Change `datasource db` in `prisma/schema.prisma`:
   ```prisma
   datasource db {
     provider = "postgresql"
     url      = env("DATABASE_URL")
   }
   ```
2. Update `DATABASE_URL` in `.env`:
   ```
   DATABASE_URL=postgresql://user:password@localhost:5432/wallet_pnl
   ```
3. Run `npx prisma db push` (or `npx prisma migrate dev`).

## Running Tests

```bash
npm test
```
