import { ed25519 } from '@noble/curves/ed25519';
import {
	ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
	type AccountMeta, type Commitment,
} from '@solana/web3.js';
import { Buffer } from 'buffer';
import type { OxlyClient } from './client.js';
import { OxlyError, invalid } from './errors.js';
import type { Market, Side } from './market.js';
import { bytesToHex, computeOrderIdBytes, hexToBytes, newNonce, resolveExpiry, type Hex } from './order-id.js';
import { PROGRAM_ERRORS } from './solana-errors.js';
import type { OrderRequest, PlacedOrder } from './trader.js';
import type { Session, UserOrder } from './types.js';

export { PROGRAM_ERRORS } from './solana-errors.js';

const ATA_PROGRAM = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
/** Anchor discriminators of the instructions, sha256("global:<name>")[..8]. */
const DISCRIMINATOR = {
	placeAsk: [171, 148, 17, 225, 237, 43, 22, 212],
	placeBid: [238, 77, 148, 91, 200, 151, 92, 146],
	cancelOrder: [95, 129, 237, 240, 8, 49, 223, 132],
	settle: [175, 42, 185, 87, 144, 131, 102, 212],
} as const;
const ACCOUNT = { market: [219, 190, 213, 55, 0, 227, 198, 154], trader: [124, 33, 101, 17, 158, 79, 26, 140], book: [72, 44, 225, 141, 178, 130, 97, 57] } as const;

export const MAX_ORDERS_PER_MARKET = 24;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function toBase58(bytes: Uint8Array): string {
	let n = 0n;
	for (const b of bytes) n = n * 256n + BigInt(b);
	let s = '';
	for (; n > 0n; n /= 58n) s = B58[Number(n % 58n)] + s;
	for (const b of bytes) { if (b) break; s = '1' + s; }
	return s;
}

/** Order id on Solana: the EVM formula with public keys as bytes32. */
export function computeOrderId(o: {
	trader: PublicKey; baseMint: PublicKey; quoteMint: PublicKey; side: Side; price: bigint; amount: bigint; nonce: bigint; expiresAt: bigint;
}): Hex {
	if (o.side !== 'buy' && o.side !== 'sell') throw invalid('side must be "buy" or "sell"');
	return bytesToHex(computeOrderIdBytes({ ...o, trader: o.trader.toBytes(), base: o.baseMint.toBytes(), quote: o.quoteMint.toBytes(), side: o.side === 'buy' ? 1 : 0 }));
}

// ── Accounts ──────────────────────────────────────────────────────────────────

const pda = (program: PublicKey, ...seeds: (string | PublicKey)[]) =>
	PublicKey.findProgramAddressSync(seeds.map((s) => (typeof s === 'string' ? Buffer.from(s) : s.toBuffer())), program)[0];

export const marketAddress = (program: PublicKey, baseMint: PublicKey, quoteMint: PublicKey) => pda(program, 'market', baseMint, quoteMint);
export const traderStateAddress = (program: PublicKey, market: PublicKey, trader: PublicKey) => pda(program, 'trader', market, trader);
export const tokenAccountAddress = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) =>
	PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

export interface MarketAccount {
	address: PublicKey;
	baseMint: PublicKey; quoteMint: PublicKey; baseTokenProgram: PublicKey; quoteTokenProgram: PublicKey; baseVault: PublicKey; quoteVault: PublicKey;
	baseDecimals: number; quoteDecimals: number; pricePrecision: number; amountPrecision: number; active: boolean;
	minBaseAmount: bigint; minQuoteAmount: bigint; nextSeq: bigint;
	bids: PublicKey; asks: PublicKey;
}

function check(data: Uint8Array, tag: readonly number[], size: number, what: string): DataView {
	if (data.length < size || tag.some((b, i) => data[i] !== b)) throw new OxlyError('invalid_account', `not a ${what} account`);
	return new DataView(data.buffer, data.byteOffset, data.byteLength);
}
const key = (d: Uint8Array, at: number) => new PublicKey(d.slice(at, at + 32));

export function decodeMarket(address: PublicKey, d: Uint8Array): MarketAccount {
	const v = check(d, ACCOUNT.market, 310, 'market');
	return {
		address, baseMint: key(d, 8), quoteMint: key(d, 40), baseTokenProgram: key(d, 72), quoteTokenProgram: key(d, 104), baseVault: key(d, 136), quoteVault: key(d, 168),
		baseDecimals: d[200]!, quoteDecimals: d[201]!, pricePrecision: d[202]!, amountPrecision: d[203]!, active: d[204] === 1,
		minBaseAmount: v.getBigUint64(206, true), minQuoteAmount: v.getBigUint64(214, true), nextSeq: v.getBigUint64(222, true),
		bids: key(d, 246), asks: key(d, 278),
	};
}

export interface TraderState { market: PublicKey; trader: PublicKey; /** Unclaimed base. */ baseAmount: bigint; /** Unclaimed quote. */ quoteAmount: bigint; orderCount: number }

export function decodeTraderState(d: Uint8Array): TraderState {
	const v = check(d, ACCOUNT.trader, 91, 'trader state');
	return { market: key(d, 8), trader: key(d, 40), baseAmount: v.getBigUint64(72, true), quoteAmount: v.getBigUint64(80, true), orderCount: v.getUint16(88, true) };
}

export interface BookOrder {
	slot: number; seq: bigint; orderId: Hex; trader: PublicKey; price: bigint; amount: bigint; filledBase: bigint; filledQuote: bigint; escrow: bigint;
	expiresAt: number; placedAt: number; status: 'OPEN' | 'PARTIAL';
}
export interface Book { market: PublicKey; side: Side; capacity: number; count: number; orders: BookOrder[] }

const BOOK_HEADER = 56;
const SLOT_SIZE = 136;

export function decodeBook(d: Uint8Array): Book {
	const v = check(d, ACCOUNT.book, BOOK_HEADER, 'order book');
	const capacity = v.getUint32(44, true);
	if (d.length < BOOK_HEADER + capacity * SLOT_SIZE) throw new OxlyError('invalid_account', 'order book account is truncated');
	const side: Side = d[40] === 0 ? 'sell' : 'buy';
	const orders: BookOrder[] = [];
	for (let slot = 0; slot < capacity; slot++) {
		const o = BOOK_HEADER + slot * SLOT_SIZE;
		const status = d[o + 132];
		if (!status) continue;
		const amount = v.getBigUint64(o + 72, true);
		orders.push({
			slot, seq: v.getBigUint64(o + 120, true), orderId: bytesToHex(d.slice(o, o + 32)), trader: key(d, o + 32),
			price: v.getBigUint64(o + 64, true), amount, filledQuote: v.getBigUint64(o + 80, true), filledBase: v.getBigUint64(o + 88, true),
			escrow: side === 'sell' ? amount : v.getBigUint64(o + 96, true),
			expiresAt: Number(v.getBigInt64(o + 104, true)), placedAt: Number(v.getBigInt64(o + 112, true)), status: status === 2 ? 'PARTIAL' : 'OPEN',
		});
	}
	return { market: key(d, 8), side, capacity, count: v.getUint32(48, true), orders };
}

/**
 * Extra accounts for placing into a nearly full book: the new order then replaces the order that expired first, or the
 * worst-priced one, and the program credits that owner. Empty while the book has room.
 */
export function evictionAccounts(program: PublicKey, book: Book, nowSeconds = Math.floor(Date.now() / 1000), each = 5, margin = 5): AccountMeta[] {
	if (book.capacity - book.count > margin) return [];
	const cmp = (d: bigint) => (d > 0n ? 1 : d < 0n ? -1 : 0);
	const expired = book.orders.filter((o) => o.expiresAt <= nowSeconds + 60).sort((a, b) => a.expiresAt - b.expiresAt || cmp(a.seq - b.seq)).slice(0, each);
	const worst = [...book.orders].sort((a, b) => cmp((book.side === 'sell' ? b.price - a.price : a.price - b.price) || b.seq - a.seq)).slice(0, each);
	const owners = new Map([...expired, ...worst].map((o) => [o.trader.toBase58(), o.trader]));
	return [...owners.values()].map((t) => ({ pubkey: traderStateAddress(program, book.market, t), isSigner: false, isWritable: true }));
}

// ── Instructions ──────────────────────────────────────────────────────────────

const w = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const eventAuthority = (program: PublicKey) => pda(program, '__event_authority');

function encode(tag: readonly number[], size: number, write: (v: DataView, bytes: Uint8Array) => void = () => {}): Buffer {
	const b = new Uint8Array(8 + size);
	b.set(tag);
	write(new DataView(b.buffer), b);
	return Buffer.from(b);
}

export function placeOrderInstruction(program: PublicKey, m: MarketAccount, o: {
	trader: PublicKey; side: Side; orderId: Hex; nonce: bigint; price: bigint; amount: bigint; expiresAt: bigint; remaining?: AccountMeta[];
}): TransactionInstruction {
	const data = encode(o.side === 'sell' ? DISCRIMINATOR.placeAsk : DISCRIMINATOR.placeBid, 64, (v, b) => {
		b.set(hexToBytes(o.orderId), 8);
		v.setBigUint64(40, o.nonce, true);
		v.setBigUint64(48, o.price, true);
		v.setBigUint64(56, o.amount, true);
		v.setBigInt64(64, o.expiresAt, true);
	});
	return new TransactionInstruction({
		programId: program, data, keys: [
			{ pubkey: o.trader, isSigner: true, isWritable: true }, r(pda(program, 'config')), r(m.baseMint), r(m.quoteMint), w(m.address),
			w(o.side === 'sell' ? m.asks : m.bids), w(traderStateAddress(program, m.address, o.trader)),
			w(tokenAccountAddress(o.trader, m.baseMint, m.baseTokenProgram)), w(tokenAccountAddress(o.trader, m.quoteMint, m.quoteTokenProgram)),
			w(m.baseVault), w(m.quoteVault), r(m.baseTokenProgram), r(m.quoteTokenProgram), r(ATA_PROGRAM), r(SystemProgram.programId),
			r(eventAuthority(program)), r(program), ...(o.remaining ?? []),
		],
	});
}

/** `refundTo` null leaves the refund as an unclaimed balance, collected later with `settle`. */
export function cancelOrderInstruction(program: PublicKey, m: MarketAccount, o: { trader: PublicKey; side: Side; slot: number; seq: bigint; refundTo: PublicKey | null }): TransactionInstruction {
	const sell = o.side === 'sell';
	return new TransactionInstruction({
		programId: program,
		data: encode(DISCRIMINATOR.cancelOrder, 13, (v) => { v.setUint8(8, sell ? 0 : 1); v.setUint32(9, o.slot, true); v.setBigUint64(13, o.seq, true); }),
		keys: [
			{ pubkey: o.trader, isSigner: true, isWritable: false }, w(m.address), w(sell ? m.asks : m.bids), w(traderStateAddress(program, m.address, o.trader)),
			r(sell ? m.baseMint : m.quoteMint), w(sell ? m.baseVault : m.quoteVault), o.refundTo ? w(o.refundTo) : r(program),
			r(sell ? m.baseTokenProgram : m.quoteTokenProgram), r(eventAuthority(program)), r(program),
		],
	});
}

export function settleInstruction(program: PublicKey, m: MarketAccount, o: { caller: PublicKey; owner: PublicKey; ownerBase: PublicKey | null; ownerQuote: PublicKey | null }): TransactionInstruction {
	return new TransactionInstruction({
		programId: program, data: encode(DISCRIMINATOR.settle, 0), keys: [
			{ pubkey: o.caller, isSigner: true, isWritable: false }, r(m.baseMint), r(m.quoteMint), w(m.address), w(traderStateAddress(program, m.address, o.owner)),
			o.ownerBase ? w(o.ownerBase) : r(program), o.ownerQuote ? w(o.ownerQuote) : r(program), w(m.baseVault), w(m.quoteVault),
			r(m.baseTokenProgram), r(m.quoteTokenProgram), r(eventAuthority(program)), r(program),
		],
	});
}

/** Create the owner's associated token account; does nothing when it exists. */
export function createTokenAccountInstruction(payer: PublicKey, owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): TransactionInstruction {
	return new TransactionInstruction({
		programId: ATA_PROGRAM, data: Buffer.from([1]), keys: [
			{ pubkey: payer, isSigner: true, isWritable: true }, w(tokenAccountAddress(owner, mint, tokenProgram)), r(owner), r(mint), r(SystemProgram.programId), r(tokenProgram),
		],
	});
}

// ── Trader ────────────────────────────────────────────────────────────────────

/** The shape of Solana wallet adapters (Phantom, Solflare, …). */
export interface SolanaWallet {
	publicKey: PublicKey;
	signTransaction(tx: Transaction): Promise<Transaction>;
	signMessage?(message: Uint8Array): Promise<Uint8Array>;
}

export interface SolanaOptions {
	client: OxlyClient;
	wallet: SolanaWallet | Keypair;
	/** Default: the network's public RPC, which is rate limited. Use your own for a bot. */
	connection?: Connection;
	commitment?: 'confirmed' | 'finalized';
	/** Priority fee in micro-lamports per compute unit. Default 0. */
	priorityFee?: number;
}

export interface SolanaPlacedOrder extends PlacedOrder { slot?: number; seq?: number }

const keypairWallet = (k: Keypair): SolanaWallet => ({
	publicKey: k.publicKey,
	signTransaction: async (tx) => { tx.partialSign(k); return tx; },
	signMessage: async (m) => ed25519.sign(m, k.secretKey.slice(0, 32)),
});

/** Trading on Solana, straight to the program from your wallet. */
export class OxlySolana {
	private constructor(
		readonly client: OxlyClient, readonly wallet: SolanaWallet, readonly connection: Connection, readonly programId: PublicKey,
		private readonly commitment: 'confirmed' | 'finalized', private readonly priorityFee: number,
	) {}

	static async create(o: SolanaOptions): Promise<OxlySolana> {
		const n = await o.client.network();
		if (n.type !== 'solana') throw invalid(`${n.name} is not a Solana network, use OxlyEvm from "@oxly/sdk/evm"`);
		const commitment = o.commitment ?? 'confirmed';
		return new OxlySolana(
			o.client, o.wallet instanceof Keypair || 'secretKey' in o.wallet ? keypairWallet(o.wallet as Keypair) : o.wallet,
			o.connection ?? new Connection(n.rpc_urls[0]!, commitment), new PublicKey(n.contracts.oxly), commitment, o.priorityFee ?? 0,
		);
	}

	get address(): string { return this.wallet.publicKey.toBase58(); }

	/** Log in with this wallet so `client.orders()`, `client.userTrades()` and private streams work. */
	login(referralCode?: string): Promise<Session> {
		const sign = this.wallet.signMessage?.bind(this.wallet);
		if (!sign) throw new OxlyError('unsupported_wallet', 'this wallet cannot sign messages');
		return this.client.platform.login(this.address, async (m) => toBase58(await sign(new TextEncoder().encode(m))), referralCode);
	}

	// ── Orders ────────────────────────────────────────────────────────────────

	/** Place a limit order and wait for confirmation. One signature, no approval. */
	async placeOrder(req: OrderRequest): Promise<SolanaPlacedOrder> {
		const { market, account, instruction, ...o } = await this.prepare(req);
		const txHash = await this.send([instruction]);
		const placed: SolanaPlacedOrder = { orderId: o.orderId, txHash, market: market.symbol, side: req.side, price: o.price, amount: o.amount, nonce: o.nonce, expiresAt: o.expiresAt };
		// An order that matched at once is already gone from the book, so slot and seq are optional.
		const hit = await this.bookOf(account, req.side).then((b) => b.orders.filter((x) => x.orderId === o.orderId).pop(), () => undefined);
		return hit ? { ...placed, slot: hit.slot, seq: Number(hit.seq) } : placed;
	}

	/** Build and validate an order without sending it, for example to add it to your own transaction. */
	async prepare(req: OrderRequest) {
		const market = await this.client.market(req.market);
		const price = market.parsePrice(req.price);
		const amount = market.parseAmount(req.amount);
		market.validate(req.side, price, amount, 'solana');
		const nonce = req.nonce ?? newNonce();
		if (nonce < 0n || nonce >> 64n) throw invalid('nonce must fit in u64');
		const expiresAt = resolveExpiry(req.expiresIn);
		const account = await this.marketAccount(market);
		const trader = this.wallet.publicKey;
		const orderId = computeOrderId({ trader, baseMint: account.baseMint, quoteMint: account.quoteMint, side: req.side, price, amount, nonce, expiresAt });
		const book = await this.bookOf(account, req.side);
		const instruction = placeOrderInstruction(this.programId, account, {
			trader, side: req.side, orderId, nonce, price, amount, expiresAt, remaining: evictionAccounts(this.programId, book),
		});
		return { market, account, price, amount, nonce, expiresAt, orderId, instruction };
	}

	/**
	 * Cancel an order and get the remaining escrow back. Takes an order from `client.orders()` or the result of
	 * `placeOrder`. Without slot and seq the order is looked up in the book by its id.
	 */
	async cancelOrder(order: Pick<UserOrder, 'market' | 'side' | 'slot' | 'seq'> & { chain_order_id?: string } | SolanaPlacedOrder): Promise<{ txHash: string }> {
		const market = await this.client.market(order.market);
		const account = await this.marketAccount(market);
		const side = order.side;
		let { slot, seq } = order;
		if (slot === undefined || slot === null || seq === undefined || seq === null) {
			const id = 'orderId' in order ? order.orderId : order.chain_order_id;
			const hit = (await this.bookOf(account, side)).orders.find((o) => o.orderId === id && o.trader.equals(this.wallet.publicKey));
			if (!hit) throw new OxlyError('OrderNotFound', 'the order is not in the book any more');
			slot = hit.slot;
			seq = Number(hit.seq);
		}
		const [mint, program] = side === 'sell' ? [account.baseMint, account.baseTokenProgram] : [account.quoteMint, account.quoteTokenProgram];
		const trader = this.wallet.publicKey;
		return { txHash: await this.send([
			createTokenAccountInstruction(trader, trader, mint, program),
			cancelOrderInstruction(this.programId, account, { trader, side, slot, seq: BigInt(seq), refundTo: tokenAccountAddress(trader, mint, program) }),
		]) };
	}

	/** Collect unclaimed balances of a market (refunds of expired or replaced orders). Returns null when there is nothing. */
	async settle(market: string): Promise<{ txHash: string; base: bigint; quote: bigint } | null> {
		const account = await this.marketAccount(await this.client.market(market));
		const s = await this.traderState(market);
		if (!s || (s.baseAmount === 0n && s.quoteAmount === 0n)) return null;
		const me = this.wallet.publicKey;
		const ix: TransactionInstruction[] = [];
		const target = (amount: bigint, mint: PublicKey, program: PublicKey) => {
			if (amount === 0n) return null;
			ix.push(createTokenAccountInstruction(me, me, mint, program));
			return tokenAccountAddress(me, mint, program);
		};
		const ownerBase = target(s.baseAmount, account.baseMint, account.baseTokenProgram);
		const ownerQuote = target(s.quoteAmount, account.quoteMint, account.quoteTokenProgram);
		ix.push(settleInstruction(this.programId, account, { caller: me, owner: me, ownerBase, ownerQuote }));
		return { txHash: await this.send(ix), base: s.baseAmount, quote: s.quoteAmount };
	}

	// ── Reads ─────────────────────────────────────────────────────────────────

	/** One side of the book straight from the chain. */
	async book(market: string, side: Side): Promise<Book> { return this.bookOf(await this.marketAccount(await this.client.market(market)), side); }

	/** Unclaimed balances and open order count, or null before the first order in this market. */
	async traderState(market: string): Promise<TraderState | null> {
		const account = await this.marketAccount(await this.client.market(market));
		const info = await this.read(traderStateAddress(this.programId, account.address, this.wallet.publicKey));
		return info && decodeTraderState(info);
	}

	/** Raw token balance of the wallet's associated token account. */
	async balance(mint: string): Promise<bigint> {
		const m = new PublicKey(mint);
		const info = await this.rpc(() => this.connection.getAccountInfo(m, this.commitment));
		if (!info) throw invalid(`mint ${mint} does not exist`);
		const acc = await this.read(tokenAccountAddress(this.wallet.publicKey, m, info.owner));
		return acc ? new DataView(acc.buffer, acc.byteOffset, acc.byteLength).getBigUint64(64, true) : 0n;
	}

	async marketAccount(market: Market): Promise<MarketAccount> {
		const address = marketAddress(this.programId, new PublicKey(market.base.address), new PublicKey(market.quote.address));
		const data = await this.read(address);
		if (!data) throw new OxlyError('market_not_found', `${market.symbol} does not exist on chain`);
		return decodeMarket(address, data);
	}

	private async bookOf(m: MarketAccount, side: Side): Promise<Book> {
		const data = await this.read(side === 'sell' ? m.asks : m.bids);
		if (!data) throw new OxlyError('invalid_account', 'order book account not found');
		return decodeBook(data);
	}
	private async read(address: PublicKey): Promise<Uint8Array | null> { return (await this.rpc(() => this.connection.getAccountInfo(address, this.commitment)))?.data ?? null; }
	private async rpc<T>(f: () => Promise<T>): Promise<T> { try { return await f(); } catch (e) { throw solanaError(e); } }

	// ── Sending ───────────────────────────────────────────────────────────────

	/** Sign, send, resend until confirmed or expired. */
	async send(instructions: TransactionInstruction[]): Promise<string> {
		const tx = new Transaction();
		tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
		if (this.priorityFee > 0) tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityFee }));
		tx.add(...instructions);
		const latest = await this.rpc(() => this.connection.getLatestBlockhash(this.commitment));
		tx.recentBlockhash = latest.blockhash;
		tx.feePayer = this.wallet.publicKey;
		let raw: Buffer;
		try { raw = (await this.wallet.signTransaction(tx)).serialize() as unknown as Buffer; } catch (cause) {
			throw new OxlyError('user_rejected', cause instanceof Error ? cause.message : 'the wallet did not sign', { cause });
		}
		const signature = await this.rpc(() => this.connection.sendRawTransaction(raw, { preflightCommitment: this.commitment as Commitment, maxRetries: 0 }));

		const deadline = Date.now() + 120_000;
		for (let i = 0; Date.now() < deadline; i++) {
			await new Promise((ok) => setTimeout(ok, 1000));
			// A hiccup of the RPC must not hide the result of a transaction that was already sent.
			const st = await this.connection.getSignatureStatuses([signature]).then((x) => x.value[0], () => undefined);
			if (st?.err) throw new OxlyError(programError(JSON.stringify(st.err)) ?? 'tx_reverted', `transaction ${signature} failed`, { details: { txHash: signature, err: st.err } });
			if (st?.confirmationStatus === 'finalized' || (st?.confirmationStatus === 'confirmed' && this.commitment === 'confirmed')) return signature;
			if (!st && i % 2 === 1) await this.connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
			if (st === null && i % 5 === 4) {
				const height = await this.connection.getBlockHeight(this.commitment).catch(() => 0);
				// Past the last valid block plus a margin for a lagging node, it can no longer land.
				if (height > latest.lastValidBlockHeight + 20) throw new OxlyError('tx_expired', `transaction ${signature} expired without being included, it is safe to send again`, { details: { txHash: signature } });
			}
		}
		throw new OxlyError('receipt_timeout', `transaction ${signature} was sent but is not confirmed yet; check it before sending again`, { details: { txHash: signature } });
	}
}

function programError(text: string): string | undefined {
	const m = /custom program error: 0x([0-9a-f]+)/i.exec(text) ?? undefined;
	const code = m ? parseInt(m[1]!, 16) : Number(/"Custom":\s*(\d+)/.exec(text)?.[1] ?? NaN);
	if (code === 1) return 'insufficient_funds'; // SPL Token and System Program: not enough tokens / lamports
	return PROGRAM_ERRORS[code - 6000];
}

function solanaError(e: unknown): OxlyError {
	if (e instanceof OxlyError) return e;
	const msg = e instanceof Error ? e.message : String(e);
	const logs = (e as { logs?: string[] }).logs;
	const text = [msg, ...(Array.isArray(logs) ? logs : [])].join('\n');
	const code = programError(text);
	if (code) return new OxlyError(code, `the program refused: ${code}`, { cause: e, details: logs });
	if (/insufficient (funds|lamports)|no record of a prior credit/i.test(text)) return new OxlyError('insufficient_funds', 'not enough SOL for the fee and account rent', { cause: e, details: logs });
	return new OxlyError('rpc_error', msg, { cause: e, details: logs });
}
