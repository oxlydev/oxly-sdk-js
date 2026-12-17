/**
 * Live tests against the public testnets. They send real testnet transactions.
 *   EVM_PRIVATE_KEY, EVM_PRIVATE_KEY_2   two funded test wallets (BSC testnet + Arbitrum Sepolia)
 *   SOLANA_KEYPAIR, SOLANA_KEYPAIR_2     paths of two funded keypair files (devnet)
 * Without them only the read tests run.
 */
import { readFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { OxlyClient, OxlyError, type Market, type NetworkKey, type WsOrderUpdate, type WsTrade, type WsUserEvent } from '../../src/index.js';
import { OxlyEvm, type EvmPlacedOrder } from '../../src/evm.js';
import { OxlySolana } from '../../src/solana.js';

const env = process.env;
const errCode = (p: Promise<unknown>) => p.then(() => 'no error', (e: OxlyError) => e.code);
const until = async (what: string, f: () => unknown, sec = 90) => {
	for (const end = Date.now() + sec * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) if (await f()) return;
	throw new Error(`timeout: ${what}`);
};

const READ: [NetworkKey, string][] = [['bsc-testnet', 'BNB/USDT'], ['arb-sepolia', 'ETH/USDT'], ['sol-devnet', 'TEST/USDC']];
describe.each(READ)('%s reads', (net, name) => {
	const c = new OxlyClient(net);
	it('every public endpoint answers', async () => {
		expect(await c.healthy()).toBe(true);
		const m = await c.market(name);
		expect(m.active).toBe(true);
		expect((await c.markets()).length).toBeGreaterThan(1);
		expect((await c.currencies()).length).toBeGreaterThan(1);
		expect((await c.tickers()).map((t) => t.market_id)).toContain(m.id);
		expect((await c.ticker(name)).symbol).toBe(m.symbol);
		expect((await c.depth(name, 5)).market_id).toBe(m.id);
		expect(Array.isArray(await c.trades(name, { limit: 3 }))).toBe(true);
		for (const i of ['1m', '1h', '1w'] as const) expect(Array.isArray(await c.candles(name, i, { limit: 10 }))).toBe(true);
		expect((await c.fees()).maker_fee_bps).toBeGreaterThanOrEqual(0);
		expect(await errCode(c.depth('NOPE/NOPE'))).toBe('not_found');
		expect(await errCode(c.orders())).toBe('not_logged_in');
		expect((await c.platform.networks()).map((n) => n.key)).toContain(net);
		expect((await c.platform.stats()).markets).toBeGreaterThan(0);
	}, 60_000);
	it('streams tickers', async () => {
		const s = c.stream();
		const got = await new Promise<{ s: string }[]>((ok, no) => { s.on('error', no); s.tickers(ok); });
		s.close();
		expect(got.length).toBeGreaterThan(1);
	}, 20_000);
});

const evmKeys = [env.EVM_PRIVATE_KEY, env.EVM_PRIVATE_KEY_2] as `0x${string}`[];
const EVM: [NetworkKey, { token: string; price: string; amount: string; native: string; nativePrice: string; nativeAmount: string }][] = [
	['bsc-testnet', { token: 'BTCB/USDT', price: '61000', amount: '0.0005', native: 'BNB/USDT', nativePrice: '90000', nativeAmount: '0.002' }],
	['arb-sepolia', { token: 'WBTC/USDT', price: '61000', amount: '0.0005', native: 'ETH/USDT', nativePrice: '90000', nativeAmount: '0.0008' }],
];

describe.skipIf(!evmKeys[0] || !evmKeys[1]).each(EVM)('%s trading', (net, t) => {
	it('place, stream, match, cancel', async () => {
		const c1 = new OxlyClient(net), c2 = new OxlyClient(net);
		const seller = await OxlyEvm.fromPrivateKey(c1, evmKeys[0]!), buyer = await OxlyEvm.fromPrivateKey(c2, evmKeys[1]!);
		await Promise.all([seller.login(), buyer.login()]);
		expect((await c1.platform.me()).wallets.map((w) => w.address.toLowerCase())).toContain(seller.address.toLowerCase());
		const m: Market = await c1.market(t.token);
		const events: WsUserEvent[] = [], trades: WsTrade[] = [];
		const s = c2.stream();
		s.on('error', (e) => { throw e; });
		s.orders(buyer.address, (e) => events.push(e));
		s.trades(t.token, (x) => trades.push(x));
		await new Promise<void>((r) => s.on('open', r));

		expect(await errCode(seller.placeOrder({ market: t.token, side: 'sell', price: '61000.001', amount: t.amount }))).toBe('InvalidPricePrecision');
		expect(await errCode(seller.cancelOrder(`0x${'11'.repeat(32)}`))).toBe('OrderNotFound');

		// Resting sell, then a larger buy at a better price: fills at the maker's price, the rest is cancelled.
		const ask = await seller.placeOrder({ market: t.token, side: 'sell', price: t.price, amount: t.amount });
		expect(await errCode(buyer.cancelOrder(ask))).toBe('NotYourOrder');
		await c1.waitForOrder(ask.orderId, { wallet: seller.address });
		const bid = await buyer.placeOrder({ market: t.token, side: 'buy', price: m.formatPrice(ask.price + 100n * m.priceTick), amount: ask.amount * 2n }, { approve: 'exact' });
		expect(bid.seq).toBeGreaterThan(ask.seq);
		expect((await c1.waitForOrder(ask.orderId, { status: ['FILLED'] })).executed_volume).toBe(String(ask.amount));
		const part = await c2.waitForOrder(bid.orderId, { status: ['PARTIAL'] });
		expect(part.avg_price).toBe(String(ask.price));
		const chain = await buyer.getOrder(bid.orderId);
		expect(chain).toMatchObject({ status: 'PARTIAL', side: 'buy', filledBase: ask.amount, seq: bid.seq });
		expect((await c2.lockedAssets()).some((l) => BigInt(l.locked) === chain!.escrow - chain!.filledQuote)).toBe(true);
		const done = await buyer.cancelOrder(part);
		expect(done.refund).toBe(chain!.escrow - chain!.filledQuote);
		expect((await c2.waitForOrder(bid.orderId, { status: ['CANCELLED'] })).close_reason).toBe(null);
		expect((await c2.userTrades({ market: t.token, limit: 5 })).some((x) => x.order_uuid === part.uuid)).toBe(true);
		await until('cancelled on our RPC', async () => (await buyer.getOrder(bid.orderId))?.status === 'CANCELLED', 20); // public RPC nodes can lag
		expect(await buyer.getOrder(`0x${'11'.repeat(32)}`)).toBe(null);
		await until('order events', () => events.filter((e) => e.e === 'orderUpdate' && e.o === bid.orderId).length >= 3);
		expect(events.filter((e): e is WsOrderUpdate => e.e === 'orderUpdate' && e.o === bid.orderId).map((e) => e.X)).toEqual(['OPEN', 'PARTIAL', 'CANCELLED']);
		expect(trades.some((x) => x.p === String(ask.price) && x.q === String(ask.amount) && !x.m)).toBe(true);
		s.close();
	}, 300_000);

	it('native coin sell, and parallel orders', async () => {
		const c = new OxlyClient(net);
		const a = await OxlyEvm.fromPrivateKey(c, evmKeys[0]!);
		await a.login();
		const req = { market: t.native, side: 'sell' as const, price: t.nativePrice, amount: t.nativeAmount };
		const before = await a.balance(`0x${'0'.repeat(40)}`);
		const placed: EvmPlacedOrder[] = await Promise.all([a.placeOrder(req), a.placeOrder(req), a.placeOrder(req)]);
		expect(new Set(placed.map((p) => p.orderId)).size).toBe(3);
		expect(before - (await a.balance(`0x${'0'.repeat(40)}`))).toBeGreaterThan(placed[0]!.amount * 3n);
		const refunds = await Promise.all(placed.map((p) => a.cancelOrder(p)));
		expect(refunds.every((r, i) => r.refund === placed[i]!.amount)).toBe(true);
	}, 300_000);
});

describe.skipIf(!evmKeys[0])('gasless relay (BSC)', () => {
	it('places and cancels, with and without permit', async () => {
		const c = new OxlyClient('bsc-testnet');
		const t = await OxlyEvm.fromPrivateKey(c, evmKeys[0]!);
		expect(await t.relay.available()).toBe(true);
		const q = await t.relay.quote('bid');
		expect(BigInt(q.cost)).toBeGreaterThan(0n);
		await t.approve((await c.network()).contracts.oxly_token!, 0n); // force the escrow permit
		for (const o of [{ market: 'BTCB/USDT', side: 'buy' as const, price: '1000', amount: '0.001' }, { market: 'OXLY/USDT', side: 'sell' as const, price: '50', amount: '100' }]) {
			const p = await t.relay.placeOrder(o);
			expect(p.request.status).toBe('confirmed');
			await until('open on our RPC', async () => (await t.getOrder(p.orderId))?.status === 'OPEN', 20);
			expect((await t.relay.cancelOrder(p)).status).toBe('confirmed');
			await until('cancelled on our RPC', async () => (await t.getOrder(p.orderId))?.status === 'CANCELLED', 20);
		}
		expect(await errCode(t.relay.placeOrder({ market: 'BNB/USDT', side: 'sell', price: '90000', amount: '0.002' }))).toBe('native_escrow_not_relayable');
		const arb = await OxlyEvm.fromPrivateKey(new OxlyClient('arb-sepolia'), evmKeys[0]!);
		expect(await arb.relay.available()).toBe(false);
		expect(await errCode(arb.relay.placeOrder({ market: 'WBTC/USDT', side: 'buy', price: '1000', amount: '0.001' }))).toBe('relay_disabled');
	}, 300_000);
});

describe.skipIf(!env.SOLANA_KEYPAIR || !env.SOLANA_KEYPAIR_2)('sol-devnet trading', () => {
	it('place, stream, match, cancel', async () => {
		const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, 'utf8'))));
		const c1 = new OxlyClient('sol-devnet'), c2 = new OxlyClient('sol-devnet');
		const seller = await OxlySolana.create({ client: c1, wallet: load(env.SOLANA_KEYPAIR!) });
		const buyer = await OxlySolana.create({ client: c2, wallet: load(env.SOLANA_KEYPAIR_2!) });
		await Promise.all([seller.login(), buyer.login()]);
		const M = 'TEST/USDC';
		const m = await c1.market(M);
		const events: WsOrderUpdate[] = [];
		const s = c2.stream();
		s.orders(buyer.address, (e) => { if (e.e === 'orderUpdate') events.push(e); });
		await new Promise<void>((r) => s.on('open', r));
		expect(await seller.balance(m.base.address)).toBeGreaterThan(0n);

		const ask = await seller.placeOrder({ market: M, side: 'sell', price: '131', amount: '0.01' });
		expect(ask.slot).toBeTypeOf('number');
		expect((await seller.book(M, 'sell')).orders.some((o) => o.orderId === ask.orderId)).toBe(true);
		await c1.waitForOrder(ask.orderId);
		const bid = await buyer.placeOrder({ market: M, side: 'buy', price: '131.5', amount: '0.02' });
		const part = await c2.waitForOrder(bid.orderId, { status: ['PARTIAL'] });
		expect(part.avg_price).toBe(String(ask.price));
		expect((await c1.waitForOrder(ask.orderId, { status: ['FILLED'] })).executed_volume).toBe(String(ask.amount));
		expect((await buyer.traderState(M))!.orderCount).toBeGreaterThan(0);
		await buyer.cancelOrder(part);
		await c2.waitForOrder(bid.orderId, { status: ['CANCELLED'] });
		expect(await errCode(buyer.cancelOrder(part))).toMatch(/^(InvalidSlot|StaleSlot)$/);
		// Cancel by id only, without slot and seq
		const low = await buyer.placeOrder({ market: M, side: 'buy', price: '20', amount: '0.01' });
		await buyer.cancelOrder({ ...low, slot: undefined, seq: undefined });
		await c2.waitForOrder(low.orderId, { status: ['CANCELLED'] });
		await until('order events', () => events.filter((e) => e.o === bid.orderId).length >= 3);
		expect(events.filter((e) => e.o === bid.orderId).map((e) => e.X)).toEqual(['OPEN', 'PARTIAL', 'CANCELLED']);
		expect(await seller.settle(M)).toSatisfy((x: unknown) => x === null || typeof x === 'object');
		s.close();
	}, 300_000);
});

describe.skipIf(!evmKeys[0] || !evmKeys[1])('afterwards', () => {
	it.each(['bsc-testnet', 'arb-sepolia'] as const)('no test order stays open on %s', async (net) => {
		for (const k of evmKeys) {
			const t = await OxlyEvm.fromPrivateKey(new OxlyClient(net), k);
			await t.login();
			await until('clean', async () => (await t.client.orders({ state: 'wait' })).filter((o) => Date.now() - Date.parse(o.created_at) < 600_000).length === 0, 30);
		}
	}, 90_000);
});
