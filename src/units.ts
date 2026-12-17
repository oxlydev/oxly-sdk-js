import { invalid } from './errors.js';

/**
 * A human decimal string ("65000.5") or a raw on-chain integer (bigint).
 * JavaScript numbers are refused on purpose: 0.1 + 0.2 must never reach a contract.
 */
export type Numeric = string | bigint;

/** "1.5", 6 → 1500000n. Exact: throws when the value has more decimals than the token. */
export function parseUnits(value: string, decimals: number): bigint {
	const m = typeof value === 'string' ? /^(\d+)(?:\.(\d+))?$/.exec(value.trim()) : null;
	if (!m) throw invalid(`"${String(value)}" is not a decimal number string such as "1.25"`);
	const frac = (m[2] ?? '').replace(/0+$/, '');
	if (frac.length > decimals) throw invalid(`"${value}" has more than ${decimals} decimals`);
	return BigInt(m[1]! + frac.padEnd(decimals, '0'));
}

/** 1500000n, 6 → "1.5". */
export function formatUnits(value: bigint | string, decimals: number): string {
	let v = BigInt(value);
	const neg = v < 0n;
	if (neg) v = -v;
	const s = v.toString().padStart(decimals + 1, '0');
	const int = s.slice(0, s.length - decimals);
	const frac = s.slice(s.length - decimals).replace(/0+$/, '');
	return (neg ? '-' : '') + int + (frac && decimals ? `.${frac}` : '');
}

export const toRaw = (value: Numeric, decimals: number): bigint => {
	if (typeof value === 'bigint') {
		if (value < 0n) throw invalid('raw amount must not be negative');
		return value;
	}
	return parseUnits(value, decimals);
};

/** Quote locked by a buy order, rounded up, exactly as the contracts do. */
export const bidEscrow = (amount: bigint, price: bigint, baseDecimals: number): bigint => {
	const scale = 10n ** BigInt(baseDecimals);
	return (amount * price + scale - 1n) / scale;
};

/** Quote value of a sell order, rounded down, exactly as the contracts do. */
export const askValue = (amount: bigint, price: bigint, baseDecimals: number): bigint => (amount * price) / 10n ** BigInt(baseDecimals);
