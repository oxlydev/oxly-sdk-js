import {
	BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, domainSeparator, encodeFunctionData, getAddress, http,
	isAddress, keccak256, maxUint256, parseEventLogs, parseSignature, zeroAddress,
	type Account, type Address, type PublicClient, type TransactionReceipt, type Transport, type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { erc20Abi, oxlyAbi } from './abi.js';
import { OxlyClient } from './client.js';
import { OxlyError, invalid } from './errors.js';
import { computeOrderIdBytes, bytesToHex, hexToBytes, newNonce, resolveExpiry, type Hex } from './order-id.js';
import { CANCEL_ORDER_TYPES, PERMIT_TYPES, PLACE_ORDER_TYPES } from './relay-types.js';
import type { OrderRequest, PlacedOrder } from './trader.js';
import type { Session, UserOrder } from './types.js';

export { erc20Abi, oxlyAbi } from './abi.js';
export { CANCEL_ORDER_TYPES, PERMIT_TYPES, PLACE_ORDER_TYPES } from './relay-types.js';

/** Native coin (BNB, ETH) in the contract. */
export const NATIVE: Address = zeroAddress;
const isNative = (a: string) => a.toLowerCase() === NATIVE;

/** Order id on BSC and Arbitrum. */
export function computeOrderId(o: {
	trader: Address; base: Address; quote: Address; side: 'buy' | 'sell'; price: bigint; amount: bigint; nonce: bigint; expiresAt: bigint;
}): Hex {
	const addr = (a: string) => {
		if (!isAddress(a, { strict: false })) throw invalid(`"${a}" is not an EVM address`);
		return hexToBytes(a);
	};
	if (o.side !== 'buy' && o.side !== 'sell') throw invalid('side must be "buy" or "sell"');
	return bytesToHex(computeOrderIdBytes({ ...o, trader: addr(o.trader), base: addr(o.base), quote: addr(o.quote), side: o.side === 'buy' ? 1 : 0 }));
}

export interface OnChainOrder {
	trader: Address; side: 'buy' | 'sell'; status: 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED';
	baseToken: Address; quoteToken: Address; price: bigint; amount: bigint; filledBase: bigint; filledQuote: bigint; escrow: bigint; expiresAt: number; seq: number;
}

export interface EvmOptions {
	client: OxlyClient;
	/** A viem wallet client with an account (browser wallet, server wallet, …). */
	wallet: WalletClient;
	/** Reads and receipts. Default: the network's public RPC. */
	publicClient?: PublicClient;
}

export interface ApproveOptions {
	/**
	 * What to do when the contract may not yet move the escrow token:
	 * `exact` approves only this order's amount (default), `max` approves once for all later orders,
	 * `never` throws `allowance_too_low`.
	 */
	approve?: 'exact' | 'max' | 'never';
}

export interface EvmPlacedOrder extends PlacedOrder { seq: number; receipt: TransactionReceipt }

/** Trading on BSC and Arbitrum, straight to the contract from your wallet. */
export class OxlyEvm {
	readonly client: OxlyClient;
	readonly wallet: WalletClient;
	readonly public: PublicClient;
	readonly account: Account;
	/** Gasless trading with OXG, on networks that have it (BSC). */
	readonly relay: OxlyRelay;
	private queue: Promise<unknown> = Promise.resolve();
	private chainChecked?: Promise<void>;
	private lastNonce?: { nonce: number; at: number };

	private constructor(o: EvmOptions & { publicClient: PublicClient }) {
		if (!o.wallet.account) throw invalid('the wallet client has no account');
		this.client = o.client;
		this.wallet = o.wallet;
		this.public = o.publicClient;
		this.account = o.wallet.account;
		this.relay = new OxlyRelay(this);
	}

	/** Use an existing viem wallet client, for example from a browser wallet. */
	static async create(o: EvmOptions): Promise<OxlyEvm> {
		return new OxlyEvm({ ...o, publicClient: o.publicClient ?? (await publicClientFor(o.client)) });
	}

	/** For bots and servers. The key stays in memory and signs locally. */
	static async fromPrivateKey(client: OxlyClient, privateKey: Hex, o: { rpcUrl?: string; transport?: Transport } = {}): Promise<OxlyEvm> {
		const chain = await chainOf(client);
		const transport = o.transport ?? http(o.rpcUrl ?? chain.rpcUrls.default.http[0]);
		let account;
		// The original error would contain the key.
		try { account = privateKeyToAccount(privateKey); } catch { throw invalid('the private key is not valid'); }
		return new OxlyEvm({
			client, wallet: createWalletClient({ account, chain, transport }), publicClient: createPublicClient({ chain, transport }) as PublicClient,
		});
	}

	get address(): Address { return this.account.address; }

	/** Log in with this wallet so `client.orders()`, `client.userTrades()` and private streams work. */
	login(referralCode?: string): Promise<Session> {
		return this.client.platform.login(this.address, (message) => this.wallet.signMessage({ account: this.account, message }), referralCode);
	}

	async contract(): Promise<Address> { return getAddress((await this.client.network()).contracts.oxly); }

	// ── Orders ────────────────────────────────────────────────────────────────

	/**
	 * Place a limit order and wait for the receipt. Checks the market rules first, approves the escrow token when
	 * needed (a separate transaction) and simulates the call, so an invalid order fails before any gas is spent.
	 */
	async placeOrder(req: OrderRequest, options: ApproveOptions = {}): Promise<EvmPlacedOrder> {
		const p = await this.prepare(req);
		const escrow = p.market.escrow(req.side, p.price, p.amount);
		const native = isNative(p.escrowToken);
		if (!native) await this.ensureAllowance(p.escrowToken, escrow, options.approve ?? 'exact');
		const address = await this.contract();
		const call = req.side === 'sell' && native
			? { functionName: 'placeAskNative', args: [p.orderId, p.nonce, p.quote, p.price, p.expiresAt], value: escrow } as const
			: { functionName: req.side === 'sell' ? 'placeAskToken' : 'placeBid', args: [p.orderId, p.nonce, p.base, p.quote, p.price, p.amount, p.expiresAt], value: native ? escrow : 0n } as const;
		const receipt = await this.send({ address, abi: oxlyAbi, ...call });
		const placed = parseEventLogs({ abi: oxlyAbi, eventName: 'OrderPlaced', logs: receipt.logs }).find((l) => l.args.orderId === p.orderId);
		if (!placed) throw new OxlyError('event_missing', 'the transaction succeeded without an OrderPlaced event', { details: { receipt } });
		return {
			orderId: p.orderId, txHash: receipt.transactionHash, market: p.market.symbol, side: req.side, price: p.price, amount: p.amount,
			nonce: p.nonce, expiresAt: p.expiresAt, seq: Number(placed.args.seq), receipt,
		};
	}

	/** Cancel an order and get the remaining escrow back. Takes an order id or an order from `client.orders()`. Works while the exchange is paused. */
	async cancelOrder(order: Hex | Pick<UserOrder, 'chain_order_id'> | Pick<PlacedOrder, 'orderId'>): Promise<{ txHash: Hex; refund: bigint; receipt: TransactionReceipt }> {
		const orderId = orderIdOf(order);
		const receipt = await this.send({ address: await this.contract(), abi: oxlyAbi, functionName: 'cancelOrder', args: [orderId] });
		const log = parseEventLogs({ abi: oxlyAbi, eventName: 'OrderCancelled', logs: receipt.logs }).find((l) => l.args.orderId === orderId);
		return { txHash: receipt.transactionHash, refund: log?.args.refundAmount ?? 0n, receipt };
	}

	/**
	 * Read an order from the contract, or null when it never existed.
	 * A filled or cancelled order keeps only `trader`, `side` and `status`; its history is in `client.orders()`.
	 */
	async getOrder(orderId: Hex): Promise<OnChainOrder | null> {
		const o = await read(async () => this.public.readContract({ address: await this.contract(), abi: oxlyAbi, functionName: 'getOrder', args: [orderId] }));
		if (isNative(o.trader)) return null;
		return {
			trader: o.trader, side: o.side === 0 ? 'sell' : 'buy', status: (['OPEN', 'PARTIAL', 'FILLED', 'CANCELLED'] as const)[o.status]!,
			baseToken: o.baseToken, quoteToken: o.quoteToken, price: o.price, amount: o.amount, filledBase: o.baseFilled, filledQuote: o.filled,
			escrow: o.side === 0 ? o.amount : o.escrowAmount, expiresAt: Number(o.expiresAt), seq: Number(o.seq),
		};
	}

	/** True when trading is paused. Cancelling still works. */
	async paused(): Promise<boolean> { return read(async () => this.public.readContract({ address: await this.contract(), abi: oxlyAbi, functionName: 'paused' })); }

	// ── Tokens ────────────────────────────────────────────────────────────────

	/** Raw balance of a token, or of the native coin for the zero address. */
	balance(token: string, owner: Address = this.address): Promise<bigint> {
		if (isNative(token)) return read(() => this.public.getBalance({ address: owner }));
		return read(() => this.public.readContract({ address: getAddress(token), abi: erc20Abi, functionName: 'balanceOf', args: [owner] }));
	}

	async allowance(token: string, spender?: Address): Promise<bigint> {
		if (isNative(token)) return maxUint256;
		return read(async () => this.public.readContract({ address: getAddress(token), abi: erc20Abi, functionName: 'allowance', args: [this.address, spender ?? (await this.contract())] }));
	}

	/** Let the exchange contract move a token. `amount` 0n revokes. */
	async approve(token: string, amount: bigint = maxUint256, spender?: Address): Promise<TransactionReceipt> {
		return this.send({ address: getAddress(token), abi: erc20Abi, functionName: 'approve', args: [spender ?? (await this.contract()), amount] });
	}

	/** @internal */
	async ensureAllowance(token: Address, needed: bigint, mode: 'exact' | 'max' | 'never'): Promise<void> {
		const have = await this.allowance(token);
		if (have >= needed) return;
		if (mode === 'never') throw new OxlyError('allowance_too_low', `approve ${token} first`, { details: { have, needed } });
		if ((await this.balance(token)) < needed) throw new OxlyError('ERC20InsufficientBalance', 'not enough balance for this order', { details: { token, needed } });
		await this.approve(token, mode === 'max' ? maxUint256 : needed);
		// Public RPCs are load balanced: wait until the node we read from has the approval too.
		for (let i = 0; i < 20 && (await this.allowance(token)) < needed; i++) await new Promise((r) => setTimeout(r, 500));
	}

	/** Build and validate an order without sending it. */
	async prepare(req: OrderRequest) {
		const market = await this.client.market(req.market);
		const price = market.parsePrice(req.price);
		const amount = market.parseAmount(req.amount);
		market.validate(req.side, price, amount, 'evm');
		const base = getAddress(market.base.address);
		const quote = getAddress(market.quote.address);
		const nonce = req.nonce ?? newNonce();
		const expiresAt = resolveExpiry(req.expiresIn);
		const orderId = computeOrderId({ trader: this.address, base, quote, side: req.side, price, amount, nonce, expiresAt });
		return { market, price, amount, base, quote, nonce, expiresAt, orderId, escrowToken: req.side === 'buy' ? quote : base };
	}

	/** Simulate, sign, send and wait. Sends are queued so parallel calls do not fight over the account nonce. */
	private async send(call: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; value?: bigint }): Promise<TransactionReceipt> {
		await (this.chainChecked ??= this.checkChain().catch((e) => { this.chainChecked = undefined; throw e; }));
		const run = this.queue.then(async () => {
			try {
				const { request } = await read(() => this.public.simulateContract({ ...call, account: this.account } as never));
				if (this.account.type === 'local') return await this.sendLocal(call);
				return await this.wallet.writeContract({ ...(request as object), account: this.account, chain: this.wallet.chain ?? null } as never);
			} catch (e) { throw evmError(e); }
		});
		this.queue = run.catch(() => {});
		const hash = await run;
		let receipt: TransactionReceipt;
		try { receipt = await this.public.waitForTransactionReceipt({ hash, timeout: 180_000 }); } catch (cause) {
			throw new OxlyError('receipt_timeout', `transaction ${hash} was sent but is not confirmed yet; check it before sending again`, { cause, details: { txHash: hash } });
		}
		if (receipt.status !== 'success') throw new OxlyError('tx_reverted', `transaction ${hash} reverted`, { details: { txHash: hash, receipt } });
		return receipt;
	}

	/** Sign here and broadcast. Sending the same bytes again is harmless, so a dropped connection is retried without risking a second order. */
	private async sendLocal(call: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[]; value?: bigint }): Promise<Hex> {
		const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args } as never);
		const tx = { to: call.address, data, value: call.value ?? 0n };
		const [gas, pending] = await Promise.all([
			read(() => this.public.estimateGas({ account: this.account, ...tx })),
			read(() => this.public.getTransactionCount({ address: this.address, blockTag: 'pending' })),
		]);
		// A lagging node may not know our previous transaction yet.
		const last = this.lastNonce && Date.now() - this.lastNonce.at < 30_000 ? this.lastNonce.nonce + 1 : 0;
		const nonce = Math.max(pending, last);
		const request = await read(() => this.wallet.prepareTransactionRequest({ account: this.account, chain: this.wallet.chain ?? null, ...tx, gas: (gas * 12n) / 10n, nonce } as never));
		const raw = await this.wallet.signTransaction({ ...(request as object), account: this.account } as never);
		const hash = keccak256(raw);
		for (let attempt = 0, maybeSent = false; ; attempt++) {
			try { await this.public.sendRawTransaction({ serializedTransaction: raw }); break; } catch (e) {
				const text = e instanceof BaseError ? `${e.message} ${e.details}` : String(e);
				if (/already known|already imported|known transaction/i.test(text) || (maybeSent && /nonce too low|nonce provided.*lower/i.test(text))) break;
				const offline = e instanceof BaseError && (BUSY.test(e.details ?? '') || !!e.walk((x) => /^(HttpRequestError|TimeoutError)$/.test((x as Error).name)));
				if (!offline) throw e;
				if (attempt >= 4) throw new OxlyError('rpc_error', `the RPC failed; transaction ${hash} may have been sent, check it before sending again`, { cause: e, details: { txHash: hash } });
				maybeSent = true;
				await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
			}
		}
		this.lastNonce = { nonce, at: Date.now() };
		return hash;
	}

	private async checkChain(): Promise<void> {
		const want = this.client.config.chainId;
		const [w, p] = await Promise.all([read(() => this.wallet.getChainId()), read(() => this.public.getChainId())]);
		if (w !== want) throw new OxlyError('wrong_chain', `the wallet is on chain ${w}, switch it to ${want}`);
		if (p !== want) throw new OxlyError('wrong_chain', `the RPC serves chain ${p}, expected ${want}`);
	}
}

async function chainOf(client: OxlyClient) {
	const n = await client.network();
	if (n.type !== 'evm') throw invalid(`${n.name} is not an EVM network, use OxlySolana from "@oxly/sdk/solana"`);
	return defineChain({
		id: n.chain_id, name: n.name, testnet: n.is_testnet, nativeCurrency: { name: n.native_currency.name, symbol: n.native_currency.symbol, decimals: n.native_currency.decimals },
		rpcUrls: { default: { http: n.rpc_urls } }, blockExplorers: { default: { name: 'Explorer', url: n.explorer_url } },
	});
}

async function publicClientFor(client: OxlyClient): Promise<PublicClient> {
	return createPublicClient({ chain: await chainOf(client), transport: http() }) as PublicClient;
}

function orderIdOf(o: Hex | Pick<UserOrder, 'chain_order_id'> | Pick<PlacedOrder, 'orderId'>): Hex {
	const id = typeof o === 'string' ? o : 'orderId' in o ? o.orderId : o.chain_order_id;
	if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw invalid(`"${id}" is not an order id`);
	return id.toLowerCase() as Hex;
}

/** Trouble of the RPC itself, as opposed to an answer about our call. viem already repeats HTTP failures. */
const BUSY = /backend|rate limit|limit exceeded|too many requests|timed? ?out|temporar|unavailable|header not found/i;

/** Run a read, again when the node was only busy. */
async function read<T>(f: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try { return await f(); } catch (e) {
			const reverted = e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError);
			if (attempt >= 4 || reverted || !(e instanceof BaseError) || !BUSY.test(e.details ?? '')) throw evmError(e);
			await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
		}
	}
}

/** viem error → OxlyError whose code is the contract's error name. */
function evmError(e: unknown): OxlyError {
	if (e instanceof OxlyError) return e;
	if (e instanceof BaseError) {
		const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
		if (r) return new OxlyError(r.data?.errorName ?? (r.reason ? 'reverted' : 'unknown_revert'), r.data?.errorName ? `the contract refused: ${r.data.errorName}` : (r.reason ?? r.shortMessage), { cause: e, details: r.data?.args });
		const name = (e.walk((x) => ['UserRejectedRequestError', 'InsufficientFundsError'].includes((x as Error).name)) as Error | null)?.name;
		if (name === 'UserRejectedRequestError') return new OxlyError('user_rejected', 'the request was rejected in the wallet', { cause: e });
		if (name === 'InsufficientFundsError') return new OxlyError('insufficient_funds', 'not enough native coin for the amount plus gas', { cause: e });
		return new OxlyError('rpc_error', e.shortMessage, { cause: e });
	}
	return new OxlyError('rpc_error', e instanceof Error ? e.message : String(e), { cause: e });
}

// ── Gasless relay ─────────────────────────────────────────────────────────────

export interface RelayConfig {
	enabled: boolean;
	chain_id: string;
	contracts: { oxly: Address; relayer: Address; gas_staking: Address; oxly_token: Address };
	costs: { ask: string; bid: string; cancel: string; permit: string };
	/** OXLY-wei per missing OXG, null while there is no price. */
	fee_per_gas: string | null;
	suggested_max_fee_per_gas: string | null;
	fee_price_source: string;
	fee_margin_bps: number;
	min_deadline_sec: number;
	operators: { healthy: number; total: number };
}
export interface RelayQuote {
	action: 'ask' | 'bid' | 'cancel';
	/** OXG the action costs. */
	cost: string;
	escrow_permit: boolean;
	oxg_available: string;
	/** Missing OXG, paid in OXLY. */
	shortfall: string;
	fee_per_gas: string | null;
	suggested_max_fee_per_gas: string | null;
	oxly_fee_now: string | null;
	/** The most the trader can be charged. */
	oxly_fee_max: string | null;
}
export interface RelayRequest {
	id: number; action: string; order_id: Hex | null; tx_hash: Hex | null;
	status: 'pending' | 'submitted' | 'confirmed' | 'reverted' | 'timeout' | 'rejected' | 'failed';
	error_code?: string | null; oxg_used?: string | null; oxly_fee?: string | null;
}
export interface RelayPlacedOrder extends PlacedOrder { request: RelayRequest }
export interface RelayOptions extends ApproveOptions {
	/** Largest OXLY fee (raw) you accept for the missing OXG. Throws `fee_too_high` above it. Default: the quoted maximum. `0n` = pay with OXG only. */
	maxOxlyFee?: bigint;
}

interface Permit { value: bigint; deadline: bigint; v: number; r: Hex; s: Hex }

/**
 * Trading without gas: you sign, an Oxly operator sends the transaction. The cost is paid with OXG from gas staking;
 * missing OXG is charged in OXLY, never above the maximum you sign.
 */
export class OxlyRelay {
	constructor(private readonly t: OxlyEvm) {}

	/** Whether gasless trading can be used now. */
	async available(): Promise<boolean> {
		if (!(await this.t.client.network()).features.relay) return false;
		const c = await this.config();
		return c.enabled && c.operators.healthy > 0;
	}

	config(): Promise<RelayConfig> { return this.t.client.http.request('/api/relay/config'); }
	quote(action: 'ask' | 'bid' | 'cancel', permit = false): Promise<RelayQuote> {
		return this.t.client.http.request('/api/relay/quote', { query: { trader: this.t.address, action, permit: permit ? 1 : 0 } });
	}
	request(id: number): Promise<RelayRequest> { return this.t.client.http.request(`/api/relay/requests/${id}`); }

	/**
	 * Place an order without gas and wait for the result. The escrow token needs an allowance: tokens with EIP-2612
	 * get it by signature, others need one normal `approve` transaction. A native coin cannot be sold or spent this way.
	 */
	async placeOrder(req: OrderRequest, options: RelayOptions = {}): Promise<RelayPlacedOrder> {
		const c = await this.domain();
		const p = await this.t.prepare(req);
		if (isNative(p.escrowToken)) throw new OxlyError('native_escrow_not_relayable', 'native coins cannot be escrowed by the relay, use placeOrder() of the trader');
		const escrow = p.market.escrow(req.side, p.price, p.amount);
		let usePermit = false;
		if ((await this.t.allowance(p.escrowToken)) < escrow) {
			usePermit = (await this.permitDomain(p.escrowToken)) !== null;
			if (!usePermit) await this.t.ensureAllowance(p.escrowToken, escrow, options.approve ?? 'exact');
		}
		const action = req.side === 'buy' ? 'bid' : 'ask';
		const escrowIsOxly = p.escrowToken.toLowerCase() === c.oxlyToken.toLowerCase();

		const res = await this.retryFee(async () => {
			const fee = await this.fee(await this.quote(action, usePermit), c, escrowIsOxly ? escrow : 0n, options.maxOxlyFee);
			// The relayer uses the escrow permit first: when both are for OXLY they need consecutive nonces.
			const escrowPermit = usePermit ? await this.permit(p.escrowToken, c.oxly, options.approve === 'max' ? maxUint256 : escrow, 0n) : null;
			const feePermit = fee.needsPermit ? await this.permit(c.oxlyToken, c.relayer, fee.max, usePermit && escrowIsOxly ? 1n : 0n) : null;
			const order = {
				trader: this.t.address, side: req.side === 'sell' ? 0 : 1, baseToken: p.base, quoteToken: p.quote, price: p.price, amount: p.amount,
				nonce: p.nonce, expiry: p.expiresAt, maxFeePerGas: fee.maxFeePerGas, deadline: deadline(c.minDeadline),
			};
			const sig = await this.sign({ domain: c.domain, types: PLACE_ORDER_TYPES, primaryType: 'PlaceOrder', message: order });
			return this.post('/api/relay/place', { order, sig, escrowPermit, feePermit });
		});
		if (res.order_id && res.order_id.toLowerCase() !== p.orderId) throw new OxlyError('invalid_response', 'the relay answered with a different order id');
		const request = await this.wait(res.id);
		return {
			orderId: p.orderId, txHash: request.tx_hash ?? res.tx_hash, market: p.market.symbol, side: req.side, price: p.price, amount: p.amount,
			nonce: p.nonce, expiresAt: p.expiresAt, request,
		};
	}

	/** Cancel without gas. */
	async cancelOrder(order: Hex | Pick<UserOrder, 'chain_order_id'> | Pick<PlacedOrder, 'orderId'>, options: Pick<RelayOptions, 'maxOxlyFee'> = {}): Promise<RelayRequest> {
		const orderId = orderIdOf(order);
		const c = await this.domain();
		const res = await this.retryFee(async () => {
			const fee = await this.fee(await this.quote('cancel'), c, 0n, options.maxOxlyFee);
			const feePermit = fee.needsPermit ? await this.permit(c.oxlyToken, c.relayer, fee.max, 0n) : null;
			const cancel = { trader: this.t.address, orderId, maxFeePerGas: fee.maxFeePerGas, deadline: deadline(c.minDeadline) };
			const sig = await this.sign({ domain: c.domain, types: CANCEL_ORDER_TYPES, primaryType: 'CancelOrder', message: cancel });
			return this.post('/api/relay/cancel', { cancel, sig, feePermit });
		});
		return this.wait(res.id);
	}

	/** Wait until a relayed transaction is final. Throws with the relay's error code when it fails. */
	async wait(id: number, timeout = 200_000): Promise<RelayRequest> {
		const end = Date.now() + timeout;
		for (;;) {
			const r = await this.request(id);
			if (r.status === 'confirmed') {
				// Let our own RPC catch up with the operator's, so an immediate read sees the result.
				if (r.tx_hash) await this.t.public.waitForTransactionReceipt({ hash: r.tx_hash, timeout: 30_000 }).catch(() => {});
				return r;
			}
			if (r.status !== 'pending' && r.status !== 'submitted') throw new OxlyError(r.error_code || r.status, `relay request ${id}: ${r.error_code || r.status}`, { details: r });
			if (Date.now() >= end) throw new OxlyError('receipt_timeout', `relay request ${id} is still ${r.status}`, { details: r });
			await new Promise((ok) => setTimeout(ok, 1500));
		}
	}

	private async domain() {
		const n = await this.t.client.network();
		if (!n.features.relay || !n.contracts.relayer || !n.contracts.oxly_token) throw new OxlyError('relay_disabled', `${n.name} has no gasless trading`);
		const c = await this.config();
		if (!c.enabled) throw new OxlyError('relay_disabled', 'gasless trading is switched off at the moment');
		if (c.contracts.relayer.toLowerCase() !== n.contracts.relayer.toLowerCase() || c.contracts.oxly.toLowerCase() !== n.contracts.oxly.toLowerCase())
			throw new OxlyError('invalid_response', 'relay and network disagree about the contract addresses');
		const relayer = getAddress(n.contracts.relayer);
		return {
			oxly: getAddress(n.contracts.oxly), relayer, oxlyToken: getAddress(n.contracts.oxly_token), minDeadline: c.min_deadline_sec,
			domain: { name: 'OxlyRelayer', version: '1', chainId: n.chain_id, verifyingContract: relayer } as const,
		};
	}

	private async fee(q: RelayQuote, c: { oxlyToken: Address; relayer: Address }, reserved: bigint, cap?: bigint) {
		if (BigInt(q.shortfall) === 0n) {
			// Covered by OXG now. Another order could use it up first, so still sign a cap, unless the caller wants OXG only.
			const suggested = cap === undefined ? BigInt(q.suggested_max_fee_per_gas ?? 0) : 0n;
			return { maxFeePerGas: suggested, needsPermit: false, max: 0n };
		}
		if (cap === 0n) throw new OxlyError('fee_too_high', `not enough OXG: ${q.shortfall} missing`, { details: q });
		if (q.suggested_max_fee_per_gas === null || q.fee_per_gas === null) throw new OxlyError('fee_price_unavailable', 'not enough OXG, and there is no OXLY price to pay the rest');
		const maxFeePerGas = BigInt(q.suggested_max_fee_per_gas);
		const max = BigInt(q.cost) * maxFeePerGas;
		if (cap !== undefined && max > cap) throw new OxlyError('fee_too_high', `the OXLY fee can be up to ${max}, above your limit ${cap}`, { details: q });
		if ((await this.t.balance(c.oxlyToken)) < max + reserved) throw new OxlyError('oxly_fee_insufficient', 'not enough OXLY for the relay fee', { details: q });
		return { maxFeePerGas, needsPermit: (await this.t.allowance(c.oxlyToken, c.relayer)) < max, max };
	}

	private readonly permitDomains = new Map<string, Promise<{ name: string; version: string } | null>>();
	/** The token's EIP-2612 domain, or null when the token has no permit. Checked against DOMAIN_SEPARATOR(). */
	private permitDomain(token: Address): Promise<{ name: string; version: string } | null> {
		let p = this.permitDomains.get(token);
		if (!p) {
			p = (async () => {
				const read = (functionName: 'name' | 'DOMAIN_SEPARATOR') => this.t.public.readContract({ address: token, abi: erc20Abi, functionName });
				try {
					const [name, separator] = await Promise.all([read('name'), read('DOMAIN_SEPARATOR'),
						this.t.public.readContract({ address: token, abi: erc20Abi, functionName: 'nonces', args: [this.t.address] })]);
					for (const version of ['1', '2']) {
						const domain = { name, version, chainId: this.t.client.config.chainId, verifyingContract: token };
						if (domainSeparator({ domain }) === separator) return { name, version };
					}
					return null;
				} catch (e) {
					if (e instanceof BaseError && e.walk((x) => /HttpRequestError|TimeoutError/.test((x as Error).name))) throw evmError(e);
					return null;
				}
			})();
			p.catch(() => this.permitDomains.delete(token));
			this.permitDomains.set(token, p);
		}
		return p;
	}

	private async permit(token: Address, spender: Address, value: bigint, offset: bigint): Promise<Permit> {
		const d = await this.permitDomain(token);
		if (!d) throw new OxlyError('permit_unsupported', `${token} has no EIP-2612 permit`);
		const owner = this.t.address;
		const nonce = (await read(() => this.t.public.readContract({ address: token, abi: erc20Abi, functionName: 'nonces', args: [owner] }))) + offset;
		const until = BigInt(Math.floor(Date.now() / 1000) + 3600);
		const sig = parseSignature(await this.sign({
			domain: { ...d, chainId: this.t.client.config.chainId, verifyingContract: token }, types: PERMIT_TYPES, primaryType: 'Permit',
			message: { owner, spender, value, nonce, deadline: until },
		}));
		return { value, deadline: until, v: Number(sig.v ?? BigInt((sig.yParity ?? 0) + 27)), r: sig.r, s: sig.s };
	}

	private async sign(data: Record<string, unknown>): Promise<Hex> {
		try { return await this.t.wallet.signTypedData({ account: this.t.account, ...data } as never); } catch (e) { throw evmError(e); }
	}

	private post(path: string, body: unknown): Promise<{ id: number; order_id: Hex; tx_hash: Hex }> { return this.t.client.http.request(path, { method: 'POST', body }); }

	/** The OXLY price can move between quote and submit: quote and sign once more. */
	private async retryFee<T>(f: () => Promise<T>): Promise<T> {
		try { return await f(); } catch (e) {
			if (e instanceof OxlyError && e.code === 'FeeTooHigh') return f();
			throw e;
		}
	}
}

const deadline = (min: number) => BigInt(Math.floor(Date.now() / 1000) + Math.max(600, min + 60));
