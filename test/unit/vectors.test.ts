import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { encodeFunctionData, hashTypedData, toEventSelector, getAbiItem } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import * as evm from '../../src/evm.js';
import * as sol from '../../src/solana.js';
import { hexToBytes, type Hex } from '../../src/index.js';

const v = JSON.parse(readFileSync(new URL('../vectors.json', import.meta.url), 'utf8'));

describe('EVM matches ethers', () => {
	const acct = privateKeyToAccount(v.evm.privateKey);
	it('order ids', () => {
		for (const o of v.evm.orderIds) expect(evm.computeOrderId({ trader: acct.address, side: o.side, base: o.base, quote: o.quote, price: BigInt(o.price), amount: BigInt(o.amount), nonce: BigInt(o.nonce), expiresAt: BigInt(o.expiresAt) })).toBe(o.orderId);
	});
	it('typed data', async () => {
		const types: Record<string, unknown> = { PlaceOrder: evm.PLACE_ORDER_TYPES, CancelOrder: evm.CANCEL_ORDER_TYPES, Permit: evm.PERMIT_TYPES };
		expect(v.evm.typedData).toHaveLength(3);
		for (const t of v.evm.typedData) {
			const data = { domain: t.domain, types: types[t.name], primaryType: t.name, message: t.message } as never;
			expect(hashTypedData(data)).toBe(t.digest);
			expect(await acct.signTypedData(data)).toBe(t.signature);
		}
	});
	it('calldata, event topic, login', async () => {
		const o = v.evm.orderIds[0];
		expect(encodeFunctionData({ abi: evm.oxlyAbi, functionName: 'placeAskToken', args: [o.orderId, BigInt(o.nonce), o.base, o.quote, BigInt(o.price), BigInt(o.amount), BigInt(o.expiresAt)] })).toBe(v.evm.calldata.placeAskToken);
		expect(encodeFunctionData({ abi: evm.oxlyAbi, functionName: 'cancelOrder', args: [o.orderId] })).toBe(v.evm.calldata.cancelOrder);
		expect(toEventSelector(getAbiItem({ abi: evm.oxlyAbi, name: 'OrderPlaced' }))).toBe(v.evm.calldata.orderPlacedTopic);
		expect(await acct.signMessage({ message: v.evm.login.message })).toBe(v.evm.login.signature);
	});
	it('never leaks a bad private key', async () => {
		const client = { network: async () => ({ type: 'evm', rpc_urls: ['http://127.0.0.1:1'], chain_id: 97, native_currency: {}, name: 'x' }) } as never;
		const e = await evm.OxlyEvm.fromPrivateKey(client, '0xsecretkey' as Hex).catch((x) => x);
		expect(e.code).toBe('invalid_argument');
		expect(JSON.stringify(e) + e.message + String(e.cause)).not.toContain('secretkey');
	});
});

describe('Solana matches Anchor', () => {
	const s = v.solana;
	const pid = new PublicKey(s.programId);
	const trader = new PublicKey(s.trader);
	const m = sol.decodeMarket(new PublicKey(s.market), hexToBytes('0x' + s.marketAccount));
	const ser = (i: TransactionInstruction) => ({ data: Buffer.from(i.data).toString('hex'), keys: i.keys.map((k) => [k.pubkey.toBase58(), k.isSigner ? 1 : 0, k.isWritable ? 1 : 0]) });
	const n = { price: BigInt(s.price), amount: BigInt(s.amount), nonce: BigInt(s.nonce), expiresAt: BigInt(s.expiresAt) };

	it('accounts', () => {
		expect(m.baseMint.toBase58()).toBe(s.baseMint);
		expect(m.quoteMint.toBase58()).toBe(s.quoteMint);
		expect([m.baseDecimals, m.quoteDecimals, m.pricePrecision, m.amountPrecision, m.active, m.minBaseAmount, m.minQuoteAmount, m.nextSeq]).toEqual([9, 6, 2, 4, true, 1000000n, 100000n, 4294967399n]);
		expect(sol.marketAddress(pid, m.baseMint, m.quoteMint).toBase58()).toBe(s.market);
		const t = sol.decodeTraderState(hexToBytes('0x' + s.traderState));
		expect([t.trader.toBase58(), t.baseAmount, t.quoteAmount, t.orderCount]).toEqual([s.trader, 11n, 22n, 3]);
		expect(() => sol.decodeMarket(pid, hexToBytes('0x' + s.traderState))).toThrow();
	});
	it('order ids', () => {
		for (const side of ['buy', 'sell'] as const) expect(sol.computeOrderId({ trader, baseMint: m.baseMint, quoteMint: m.quoteMint, side, ...n })).toBe(s.orderIds[side]);
	});
	it('instructions', () => {
		for (const [side, name] of [['sell', 'placeAsk'], ['buy', 'placeBid']] as const)
			expect(ser(sol.placeOrderInstruction(pid, m, { trader, side, orderId: s.orderIds[side], ...n }))).toEqual(s.instructions[name]);
		const at = { slot: 7, seq: 4294967301n, trader };
		expect(ser(sol.cancelOrderInstruction(pid, m, { ...at, side: 'sell', refundTo: sol.tokenAccountAddress(trader, m.baseMint, m.baseTokenProgram) }))).toEqual(s.instructions.cancelAsk);
		expect(ser(sol.cancelOrderInstruction(pid, m, { ...at, side: 'buy', refundTo: null }))).toEqual(s.instructions.cancelBidNoAccount);
		const ownerQuote = sol.tokenAccountAddress(trader, m.quoteMint, m.quoteTokenProgram);
		expect(ser(sol.settleInstruction(pid, m, { caller: trader, owner: trader, ownerBase: null, ownerQuote }))).toEqual(s.instructions.settleQuote);
		expect(ser(sol.createTokenAccountInstruction(trader, trader, m.quoteMint, m.quoteTokenProgram))).toEqual(s.instructions.createTokenAccount);
	});
	it('book and eviction', () => {
		const book = sol.decodeBook(hexToBytes('0x' + s.book));
		expect([book.side, book.capacity, book.count, book.orders.length]).toEqual(['sell', 8, 6, 6]);
		expect(book.orders.map((o) => o.slot)).toEqual([0, 1, 2, 4, 5, 7]);
		expect(book.orders[1]).toMatchObject({ price: 950n, amount: 1000n, filledBase: 400n, filledQuote: 30n, status: 'PARTIAL', seq: 6n, expiresAt: 1800000000, escrow: 1000n });
		expect(sol.evictionAccounts(pid, book, s.evictionNow, 2).map((a) => a.pubkey.toBase58())).toEqual(s.evictions);
		expect(sol.evictionAccounts(pid, { ...book, capacity: 256 })).toEqual([]);
	});
	it('a full place transaction with 10 evictions fits in one packet', () => {
		const remaining = Array.from({ length: 10 }, () => ({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }));
		const tx = new Transaction({ feePayer: trader, recentBlockhash: PublicKey.default.toBase58() });
		tx.add(sol.placeOrderInstruction(pid, m, { trader, side: 'buy', orderId: s.orderIds.buy, ...n, remaining }));
		expect(tx.serializeMessage().length + 65).toBeLessThanOrEqual(1232 - 60); // room for the compute budget instructions
	});
	it('keypair login signature', async () => {
		const k = Keypair.fromSeed(hexToBytes(s.seed));
		const client = { network: async () => ({ type: 'solana', rpc_urls: ['http://127.0.0.1:1'], contracts: { oxly: s.programId } }), platform: { login: async (a: string, f: (m: string) => Promise<string>) => [a, await f('hi')] } } as never;
		const t = await sol.OxlySolana.create({ client, wallet: k, connection: new Connection('http://127.0.0.1:1') });
		const [addr, sig] = (await t.login()) as never as [string, string];
		expect(addr).toBe(s.trader);
		const { ed25519 } = await import('@noble/curves/ed25519');
		expect(ed25519.verify(Uint8Array.from(Buffer.from(b58(sig))), new TextEncoder().encode('hi'), k.publicKey.toBytes())).toBe(true);
	});
});

function b58(s: string): Uint8Array {
	const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
	let n = 0n;
	for (const c of s) n = n * 58n + BigInt(A.indexOf(c));
	const out: number[] = [];
	for (; n > 0n; n /= 256n) out.unshift(Number(n % 256n));
	for (const c of s) { if (c !== '1') break; out.unshift(0); }
	return Uint8Array.from(out);
}
