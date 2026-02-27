import Decimal from "decimal.js";

Decimal.set({ precision: 36, rounding: Decimal.ROUND_HALF_UP });

export { Decimal };

export const ZERO = new Decimal(0);
export const ONE = new Decimal(1);
export const WEI = new Decimal("1e18");

/** Convert a raw token amount (bigint string) to human-readable using decimals. */
export function fromRaw(rawAmount: string, decimals: number): Decimal {
  return new Decimal(rawAmount).div(new Decimal(10).pow(decimals));
}

/** Convert a human-readable amount to raw using decimals. */
export function toRaw(humanAmount: Decimal, decimals: number): string {
  return humanAmount.times(new Decimal(10).pow(decimals)).toFixed(0);
}

/** Convert wei string to ETH Decimal. */
export function weiToEth(wei: string): Decimal {
  return new Decimal(wei).div(WEI);
}

/** Floor a Date to the nearest hour (for price cache bucketing). */
export function floorToHour(date: Date): Date {
  const d = new Date(date);
  d.setMinutes(0, 0, 0);
  return d;
}

/** Safe Decimal from nullable string. */
export function dec(value: string | null | undefined): Decimal {
  if (!value) return ZERO;
  try {
    return new Decimal(value);
  } catch {
    return ZERO;
  }
}
