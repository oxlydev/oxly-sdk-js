import { OxlyError, invalid } from './errors.js';
import { HttpClient, type HttpOptions, type TokenSource } from './http.js';
import { Market, marketId } from './market.js';
import { resolveNetwork, type NetworkConfig, type NetworkKey } from './networks.js';
import { OxlyPlatform } from './platform.js';
import { OxlyStream, type StreamOptions } from './stream.js';
import type { ApiCurrency, ApiMarket, Candle, Claim, Depth, Fees, LockedAsset, NetworkInfo, OrderStatus, PublicTrade, Ticker, UserOrder, UserTrade } from './types.js';

export const CANDLE_MINUTES = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440, '1w': 10080 } as const;
export type Interval = keyof typeof CANDLE_MINUTES;

export interface ClientOptions extends HttpOptions {
	/** Login token, or a function returning the current one. `login()` sets it for you. */
	token?: TokenSource;
}

export interface OrdersQuery {
	/** `wait` open, `done` filled, `cancel` cancelled or expired. Default: all. */
	state?: 'wait' | 'done' | 'cancel' | readonly ('wait' | 'done' | 'cancel')[];
	/** Up to 200. */
	limit?: number;
	page?: number;
	orderBy?: 'asc' | 'desc';
	/** Which wallet, when the account has several for this network. */
	wallet?: string;
}

/** Market data and account data of one network. Needs no wallet. */
export class OxlyClient {
	readonly config: NetworkConfig;
	readonly platform: OxlyPlatform;
	readonly http: HttpClient;
	private token: TokenSource;
	private info?: Promise<NetworkInfo>;

	constructor(network: NetworkKey | NetworkConfig, options: ClientOptions = {}) {
		this.config = resolveNetwork(network);
		this.token = options.token;
		const token = () => this.getToken();
		this.http = new HttpClient(this.config.apiUrl, token, options);
		this.platform = new OxlyPlatform(new HttpClient(this.config.platformUrl, token, options), (t) => this.setToken(t));
	}

	setToken(token: TokenSource): void { this.token = token; }
	async getToken(): Promise<string | null> {
		return (typeof this.token === 'function' ? await this.token() : this.token) ?? null;
	}

	// ── Public data ───────────────────────────────────────────────────────────

	/** Chain, contract addresses, tokens and markets. Cached; pass `true` to reload. */
	network(refresh = false): Promise<NetworkInfo> {
		if (!this.info || refresh) {
			const p = this.http.request<NetworkInfo>('/api/v2/public/network').then((n) => {
				// Never trade against a server that is not the network the caller asked for.
				if (n.chain_id !== this.config.chainId || n.type !== this.config.type || n.is_testnet !== (this.config.environment === 'testnet'))
					throw new OxlyError('network_mismatch', `${this.config.apiUrl} serves ${n.name} (${n.chain_id}), expected ${this.config.name} (${this.config.chainId})`);
				return n;
			});
			p.catch(() => { if (this.info === p) this.info = undefined; });
			this.info = p;
		}
		return this.info;
	}

	async markets(refresh = false): Promise<Market[]> { return (await this.network(refresh)).markets.map((m) => new Market(m)); }

	/** One market by any spelling: "BNB/USDT", "BNB_USDT", "bnbusdt". */
	async market(name: string): Promise<Market> {
		const id = marketId(name);
		const find = (l: ApiMarket[]) => l.find((m) => m.id === id);
		const m = find((await this.network()).markets) ?? find((await this.network(true)).markets);
		if (!m) throw new OxlyError('market_not_found', `${name} is not listed on ${this.config.name}`);
		return new Market(m);
	}

	currencies(): Promise<ApiCurrency[]> { return this.http.request('/api/v2/public/currencies'); }
	tickers(): Promise<Ticker[]> { return this.http.request('/api/v2/public/markets/tickers'); }
	ticker(market: string): Promise<Ticker> { return this.http.request(`/api/v2/public/markets/${marketId(market)}/tickers`); }

	/** Order book, best price first on both sides. `limit` per side, up to 500. */
	depth(market: string, limit = 50): Promise<Depth> { return this.http.request(`/api/v2/public/markets/${marketId(market)}/depth`, { query: { limit } }); }

	/** Latest trades. `limit` up to 200. */
	trades(market: string, o: { limit?: number; orderBy?: 'asc' | 'desc' } = {}): Promise<PublicTrade[]> {
		return this.http.request(`/api/v2/public/markets/${marketId(market)}/trades`, { query: { limit: o.limit, order_by: o.orderBy } });
	}

	/** Candles, oldest first. `from` / `to` are unix seconds; the default range is the last `limit` candles. */
	async candles(market: string, interval: Interval, o: { from?: number; to?: number; limit?: number } = {}): Promise<Candle[]> {
		const period = Object.hasOwn(CANDLE_MINUTES, interval) ? CANDLE_MINUTES[interval] : undefined;
		if (!period) throw invalid(`interval must be one of ${Object.keys(CANDLE_MINUTES).join(', ')}`);
		const limit = o.limit ?? 500;
		const to = Math.floor(o.to ?? Date.now() / 1000);
		const from = Math.max(0, Math.floor(o.from ?? to - limit * period * 60));
		const rows = await this.http.request<[string, string, string, string, string, string][]>(`/api/v2/public/markets/${marketId(market)}/k-line`, {
			query: { period, time_from: from, time_to: to, limit },
		});
		return rows.map(([time, open, high, low, close, volume]) => ({ time: Number(time), open, high, low, close, volume }));
	}

	/** Maker and taker fees. With a trader address, includes the gas staking discount where available. */
	fees(trader?: string): Promise<Fees> { return this.http.request('/api/v2/public/fees', { query: { trader } }); }

	async healthy(): Promise<boolean> {
		try { return (await this.http.text('/health')).trim() === 'ok'; } catch { return false; }
	}

	// ── Account data (login required) ─────────────────────────────────────────

	async orders(q: OrdersQuery = {}): Promise<UserOrder[]> {
		const state = q.state === undefined ? undefined : typeof q.state === 'string' ? [q.state] : q.state;
		const list = await this.http.request<UserOrder[]>('/api/v2/market/orders', {
			auth: true, query: { 'state[]': state, limit: q.limit, page: q.page, order_by: q.orderBy, wallet: q.wallet },
		});
		return list.map((o) => ({ ...o, id: String(o.id) }));
	}

	async userTrades(q: { market?: string; limit?: number; page?: number; orderBy?: 'asc' | 'desc'; wallet?: string } = {}): Promise<UserTrade[]> {
		const list = await this.http.request<UserTrade[]>('/api/v2/market/trades', {
			auth: true, query: { market: q.market && marketId(q.market), limit: q.limit, page: q.page, order_by: q.orderBy, wallet: q.wallet },
		});
		return list.map((t) => ({ ...t, order_id: String(t.order_id) }));
	}

	/** Funds locked in open orders, per token. */
	lockedAssets(wallet?: string): Promise<LockedAsset[]> { return this.http.request('/api/v2/market/locked_assets', { auth: true, query: { wallet } }); }

	/** Balances waiting to be collected with `settle()`. Solana only, always empty on EVM. */
	claims(wallet?: string): Promise<Claim[]> { return this.http.request('/api/v2/market/claims', { auth: true, query: { wallet } }); }

	/**
	 * Wait until the API shows an order, optionally until it reaches one of `status`.
	 * Takes the id returned by `placeOrder` (`chain_order_id`) or a `uuid`.
	 */
	async waitForOrder(orderId: string, o: { status?: readonly OrderStatus[]; timeout?: number; wallet?: string } = {}): Promise<UserOrder> {
		const id = orderId.toLowerCase();
		const end = Date.now() + (o.timeout ?? 60_000);
		for (;;) {
			const hit = (await this.orders({ limit: 200, wallet: o.wallet })).find((x) => x.chain_order_id === id || x.uuid === id);
			if (hit && (!o.status || o.status.includes(hit.status))) return hit;
			if (Date.now() >= end) throw new OxlyError('timeout', hit ? `order ${orderId} is still ${hit.status}` : `order ${orderId} is not indexed yet`);
			await new Promise((r) => setTimeout(r, 1000));
		}
	}

	/** Live data. Private streams use this client's login token. */
	stream(options: Partial<StreamOptions> = {}): OxlyStream {
		return new OxlyStream({ url: this.config.wsUrl, token: () => this.getToken(), ...options });
	}
}
