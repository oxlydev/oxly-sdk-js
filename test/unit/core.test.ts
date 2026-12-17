import { describe, expect, it } from 'vitest';
import { Market, NETWORKS, OxlyError, bidEscrow, askValue, computeOrderIdBytes, formatUnits, marketId, newNonce, pairName, parseJson, parseUnits, resolveExpiry, resolveNetwork, toJson, type ApiMarket } from '../../src/index.js';

const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as OxlyError).code; } return 'no error'; };
const token = (symbol: string, decimals: number) => ({ id: symbol.toLowerCase(), symbol, name: symbol, address: '0x0000000000000000000000000000000000000001', contract_address: null, decimals, precision: 8, icon_url: '' });
export const market = (o: Partial<ApiMarket> = {}, bd = 18, qd = 6) => new Market({
	id: 'ethusdt', symbol: 'ETH_USDT', name: 'ETH/USDT', base_unit: 'eth', quote_unit: 'usdt', min_price: '0', max_price: '0', min_amount: '100000000000000', min_quote_amount: '500000',
	amount_precision: 4, price_precision: 2, state: 'active', created_at_block: 1, base_currency: token('ETH', bd), quote_currency: token('USDT', qd), ...o,
});

describe('units', () => {
	it('converts exactly', () => {
		expect(parseUnits('1.5', 6)).toBe(1500000n);
		expect(parseUnits('0.000000000000000001', 18)).toBe(1n);
		expect(parseUnits('65000.50', 18)).toBe(65000500000000000000000n);
		expect(parseUnits('1.50', 1)).toBe(15n);
		expect(parseUnits('7', 0)).toBe(7n);
		expect(formatUnits(1500000n, 6)).toBe('1.5');
		expect(formatUnits('1', 18)).toBe('0.000000000000000001');
		expect(formatUnits(0n, 18)).toBe('0');
		expect(formatUnits(1200n, 0)).toBe('1200');
		expect(formatUnits(-1500000n, 6)).toBe('-1.5');
	});
	it('round-trips', () => {
		for (let i = 0; i < 2000; i++) {
			const raw = BigInt(Math.floor(Math.random() * 1e15)) * BigInt(Math.floor(Math.random() * 1e6));
			for (const d of [0, 1, 6, 9, 18]) expect(parseUnits(formatUnits(raw, d), d)).toBe(raw);
		}
	});
	it('refuses anything inexact', () => {
		for (const bad of ['1.2345678', '1e5', '-1', '', '.5', '1.', '1,000', '0x10', 'abc', ' ']) expect(code(() => parseUnits(bad, 6)), bad).toBe('invalid_argument');
		expect(code(() => parseUnits(1.5 as never, 6))).toBe('invalid_argument');
	});
	it('rounds escrow like the contract', () => {
		expect(bidEscrow(1n, 1n, 18)).toBe(1n);
		expect(askValue(1n, 1n, 18)).toBe(0n);
		expect(bidEscrow(10n ** 18n, 650250000n, 18)).toBe(650250000n);
	});
});

describe('market', () => {
	it('normalizes names', () => {
		for (const n of ['BNB/USDT', 'BNB_USDT', 'bnb-usdt', 'bnbusdt', 'BNBUSDT']) { expect(marketId(n)).toBe('bnbusdt'); expect(pairName(n)).toBe('BNBUSDT'); }
		expect(code(() => marketId('/'))).toBe('invalid_argument');
	});
	it('applies the contract rules', () => {
		const m = market();
		const ok = (p: string, a: string, side: 'buy' | 'sell' = 'buy') => code(() => m.validate(side, m.parsePrice(p), m.parseAmount(a)));
		expect(m.priceTick).toBe(10000n);
		expect(m.amountTick).toBe(10n ** 14n);
		expect(ok('2500.25', '0.01')).toBe('no error');
		expect(ok('2500.255', '0.01')).toBe('InvalidPricePrecision');
		expect(ok('2500.25', '0.01001')).toBe('InvalidAmountPrecision');
		expect(ok('2500.25', '0.0001')).toBe('OrderValueBelowMinimum');
		expect(ok('0', '1')).toBe('ZeroPrice');
		expect(ok('1', '0')).toBe('ZeroAmount');
		expect(code(() => m.validate('hold' as never, 10000n, 10n ** 18n))).toBe('invalid_argument');
		const big = market({ min_amount: '10000000000000000' });
		expect(code(() => big.validate('sell', 2500000000n, 10n ** 14n))).toBe('AmountBelowMinimum');
		expect(code(() => market({ state: 'disabled' }).validate('sell', 1n, 1n))).toBe('MarketNotActive');
		expect(code(() => m.validate('buy', (1n << 64n) / 10000n * 10000n + 10000n, 10n ** 18n, 'solana'))).toBe('PriceOverflow');
		expect(code(() => m.validate('buy', 1n << 128n, 10n ** 18n))).toBe('PriceOverflow');
	});
	it('rounds to ticks', () => {
		const m = market();
		expect(m.formatPrice(m.roundPrice('2500.259'))).toBe('2500.25');
		expect(m.formatPrice(m.roundPrice('2500.251', 'up'))).toBe('2500.26');
		expect(m.formatPrice(m.roundPrice('2500.25', 'up'))).toBe('2500.25');
		expect(m.formatAmount(m.roundAmount('0.123456'))).toBe('0.1234');
	});
});

describe('json', () => {
	it('keeps large integers', () => {
		expect(parseJson('{"id":9223372036854775807,"a":[-9007199254740993, 1],"s":"9223372036854775807 \\" 12345678901234567890","f":1.5e3,"n":null}'))
			.toEqual({ id: '9223372036854775807', a: ['-9007199254740993', 1], s: '9223372036854775807 " 12345678901234567890', f: 1500, n: null });
		expect(parseJson('"\\\\"')).toBe('\\');
		expect(() => parseJson('{bad')).toThrow();
		expect(toJson({ a: 1n << 80n, b: [1n] })).toBe('{"a":"1208925819614629174706176","b":["1"]}');
	});
});

describe('order id inputs', () => {
	const base = { trader: new Uint8Array(20), base: new Uint8Array(20), quote: new Uint8Array(20), side: 0 as const, price: 1n, amount: 1n, nonce: 1n };
	it('needs a fixed expiry and uint256 values', () => {
		expect(code(() => computeOrderIdBytes({ ...base, expiresAt: 0n }))).toBe('invalid_argument');
		expect(code(() => computeOrderIdBytes({ ...base, price: 1n << 256n, expiresAt: 1n }))).toBe('invalid_argument');
		expect(code(() => computeOrderIdBytes({ ...base, trader: new Uint8Array(19), expiresAt: 1n }))).toBe('invalid_argument');
	});
	it('makes unique increasing u64 nonces', () => {
		let last = 0n;
		for (let i = 0; i < 5000; i++) { const n = newNonce(); expect(n > last).toBe(true); last = n; }
		expect(last < 1n << 64n).toBe(true);
	});
	it('bounds the expiry', () => {
		expect(resolveExpiry(undefined, 1000)).toBe(1n + 30n * 86400n);
		expect(resolveExpiry(365 * 86400, 0)).toBe(365n * 86400n - 60n);
		for (const bad of [0, -1, NaN, 366 * 86400]) expect(code(() => resolveExpiry(bad))).toBe('invalid_argument');
	});
});

it('networks: testnet and mainnet never share a host or chain id', () => {
	const all = Object.values(NETWORKS);
	expect(new Set(all.map((n) => n.apiUrl)).size).toBe(6);
	expect(new Set(all.map((n) => n.chainId)).size).toBe(6);
	for (const n of all) expect(/testnet/.test(n.apiUrl + n.platformUrl)).toBe(n.environment === 'testnet');
	expect(code(() => resolveNetwork('eth' as never))).toBe('invalid_argument');
	expect(code(() => resolveNetwork('toString' as never))).toBe('invalid_argument');
});
