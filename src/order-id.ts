import { keccak_256 } from '@noble/hashes/sha3';
import { invalid } from './errors.js';

export type Hex = `0x${string}`;

export interface OrderIdInput {
	/** 20 bytes on EVM, 32 bytes on Solana. */
	trader: Uint8Array;
	base: Uint8Array;
	quote: Uint8Array;
	/** 0 = sell (ask), 1 = buy (bid). */
	side: 0 | 1;
	price: bigint;
	amount: bigint;
	nonce: bigint;
	/** Unix seconds. Must be the exact value sent to the contract, never 0. */
	expiresAt: bigint;
}

export const bytesToHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

export function hexToBytes(hex: string): Uint8Array {
	const m = /^0x((?:[0-9a-fA-F]{2})*)$/.exec(hex);
	if (!m) throw invalid(`"${hex}" is not a 0x hex string`);
	return Uint8Array.from(m[1]!.match(/../g) ?? [], (x) => parseInt(x, 16));
}

/**
 * keccak256(abi.encode(trader, base, quote, side, price, amount, nonce, expiresAt)).
 * The contract recomputes this value and rejects the order when it differs, so the id is known before sending.
 */
export function computeOrderIdBytes(o: OrderIdInput): Uint8Array {
	const buf = new Uint8Array(256);
	[o.trader, o.base, o.quote].forEach((a, i) => {
		if (a.length !== 20 && a.length !== 32) throw invalid('address must be 20 (EVM) or 32 (Solana) bytes');
		buf.set(a, i * 32 + 32 - a.length);
	});
	if (o.expiresAt <= 0n) throw invalid('expiresAt must be a fixed time: with 0 the contract picks the time and the id cannot be computed');
	[BigInt(o.side), o.price, o.amount, o.nonce, o.expiresAt].forEach((v, i) => {
		if (v < 0n || v >> 256n) throw invalid('value does not fit in uint256');
		buf.set(hexToBytes(`0x${v.toString(16).padStart(64, '0')}`), (i + 3) * 32);
	});
	return keccak_256(buf);
}

let last = 0n;
/** A unique, increasing nonce that fits in u64 (microsecond-like clock value). */
export function newNonce(): bigint {
	const now = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
	last = now > last ? now : last + 1n;
	return last;
}

export const DEFAULT_EXPIRY_SECONDS = 30 * 86400;
export const MAX_EXPIRY_SECONDS = 365 * 86400;

/** Seconds from now → fixed unix time. Default 30 days, maximum 365 days. */
export function resolveExpiry(expiresIn: number = DEFAULT_EXPIRY_SECONDS, nowMs: number = Date.now()): bigint {
	if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw invalid('expiresIn must be a positive number of seconds');
	if (expiresIn > MAX_EXPIRY_SECONDS) throw invalid('expiresIn must be at most 365 days');
	// A minute below the limit, so a chain clock slightly behind ours does not reject the order.
	return BigInt(Math.floor(nowMs / 1000) + Math.floor(Math.min(expiresIn, MAX_EXPIRY_SECONDS - 60)));
}
