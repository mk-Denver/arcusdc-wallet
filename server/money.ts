/**
 * USDC money helpers. Internally every amount is an integer in micro-USDC
 * (6 decimals). Decimal strings only exist at the HTTP / DB-string boundary.
 */

export const USDC_DECIMALS = 6;
export const USDC_SCALE = 1_000_000n;

export class AmountError extends Error {}

const DECIMAL = /^(\d+)(?:\.(\d{1,6}))?$/;

/** Parse a decimal USDC string ("12.5") into micro-USDC (12_500_000n). */
export function parseUsdc(input: string | number): bigint {
  const raw = typeof input === 'number' ? String(input) : input.trim();
  if (raw === '' || raw.startsWith('-')) throw new AmountError('amount must be a positive number');
  const match = DECIMAL.exec(raw);
  if (!match) throw new AmountError('amount must be a positive decimal with at most 6 decimal places');
  const whole = BigInt(match[1]!);
  const frac = (match[2] ?? '').padEnd(USDC_DECIMALS, '0');
  return whole * USDC_SCALE + BigInt(frac);
}

/** Format micro-USDC into a trimmed decimal USDC string. */
export function formatUsdc(micro: bigint): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / USDC_SCALE;
  const frac = (abs % USDC_SCALE).toString().padStart(USDC_DECIMALS, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** ceil(amount * bps / 10_000) */
export function ceilBps(amount: bigint, bps: bigint): bigint {
  if (bps <= 0n) return 0n;
  return (amount * bps + 9_999n) / 10_000n;
}

/** Coerce a DB numeric/bigint column (string | number | bigint) into a bigint. */
export function toMicro(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(Math.trunc(value));
  if (typeof value === 'string') return BigInt(value === '' ? '0' : value.split('.')[0]!);
  return 0n;
}
