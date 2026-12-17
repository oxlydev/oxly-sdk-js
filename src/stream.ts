import { OxlyError, invalid } from './errors.js';
import type { TokenSource } from './http.js';
import { parseJson } from './json.js';
import { pairName } from './market.js';
import type { Interval } from './client.js';

export interface WsTicker {
	e: '24hrTicker'; E: number;
	/** Pair, "BNBUSDT". */ s: string;
	/** Last price. */ c: string;
	o: string; h: string; l: string;
	/** Price change. */ p: string;
	/** Price change in percent. */ P: string;
	/** Weighted average price. */ w: string;
	/** Base volume. */ v: string;
	/** Quote volume. */ q: string;
	/** Trade count. */ n: number;
	/** Amount of the last trade. */ Q: string;
	/** Best bid price / amount. */ b: string; B: string;
	/** Best ask price / amount. */ a: string; A: string;
	O: number; C: number;
}
export interface WsKline {
	e: 'kline'; E: number; s: string;
	k: { /** Open time, ms. */ t: number; /** Close time, ms. */ T: number; s: string; i: string; o: string; h: string; l: string; c: string; v: string; /** Candle is closed. */ x: boolean };
}
/** A full 20-level snapshot of each side: replace the whole book, it is not a delta. */
export interface WsDepth { e: 'depthUpdate'; E: number; s: string; bids: [price: string, amount: string][]; asks: [price: string, amount: string][] }
export interface WsTrade { e: 'trade'; E: number; s: string; t: string; p: string; q: string; T: number; /** true = the buyer was the maker, so the taker sold. */ m: boolean }
export interface WsOrderUpdate {
	e: 'orderUpdate'; E: number; /** "BNB_USDT" */ s: string;
	/** Order uuid. */ i: string;
	/** On-chain order id, the one returned by placeOrder. */ o: string;
	S: 'ASK' | 'BID'; X: 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED';
	p: string; q: string;
	/** Filled base. */ z: string;
	/** Filled quote. */ Z: string;
	t: string; T: number;
	/** Sequence number. */ n: number | null;
	/** Solana slot. */ l: number | null;
	/** Why it was closed by the exchange. */ r: 'evicted' | 'expired' | null;
}
export interface WsRelayUpdate { e: 'relayUpdate'; E: number; id: number; action: string; order_id: string; tx_hash: string; status: 'confirmed' | 'reverted' | 'timeout'; oxg_used: string; oxly_fee: string; error_code: string }
export interface WsWrappedFallback { e: 'wbnbFallback'; E?: number; a: string; t: string }
export type WsUserEvent = WsOrderUpdate | WsRelayUpdate | WsWrappedFallback;

/** The part of the WebSocket API the SDK uses; matches browsers, Node 22+ and the `ws` package. */
export interface WebSocketLike {
	readyState: number;
	send(data: string): void;
	close(code?: number): void;
	onopen: ((e: any) => void) | null;
	onmessage: ((e: any) => void) | null;
	onclose: ((e: any) => void) | null;
	onerror: ((e: any) => void) | null;
}
export type WebSocketConstructor = new (url: string) => WebSocketLike;

export interface StreamOptions {
	url: string;
	token?: TokenSource;
	/** Needed on Node 20, which has no global WebSocket: pass the class from the `ws` package. */
	WebSocket?: WebSocketConstructor;
	/** How often the connection is checked, ms. Default 25000. */
	heartbeat?: number;
	/** Longest pause between reconnects, ms. Default 30000. */
	maxBackoff?: number;
}

export type Unsubscribe = () => void;
type Handler = (data: any) => void;
type Events = { open: () => void; close: () => void; /** Connected again after a drop: reload anything you missed over REST. */ reconnect: () => void; error: (e: OxlyError) => void };

const INTERVALS = new Set(['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w']);
/** The server closes a connection that sends a message above 4096 bytes. */
const MAX_REQUEST = 3500;

/**
 * WebSocket client. Connects on the first subscription, reconnects by itself with back-off,
 * and subscribes again to everything after a reconnect.
 */
export class OxlyStream {
	private ws?: WebSocketLike;
	private ready = false;
	private connecting = false;
	private closed = false;
	private opened = false;
	private attempts = 0;
	private nextId = 1;
	private generation = 0;
	private readonly handlers = new Map<string, Set<Handler>>();
	private readonly pending = new Map<number, string[]>();
	private readonly listeners: { [K in keyof Events]: Set<Events[K]> } = { open: new Set(), close: new Set(), reconnect: new Set(), error: new Set() };
	private retryTimer?: ReturnType<typeof setTimeout>;
	private beat?: ReturnType<typeof setInterval>;
	private lastMessage = 0;

	constructor(private readonly o: StreamOptions) {}

	on<K extends keyof Events>(event: K, cb: Events[K]): Unsubscribe {
		this.listeners[event].add(cb);
		return () => { this.listeners[event].delete(cb); };
	}

	/** Every market, once per second. */
	tickers(cb: (t: WsTicker[]) => void): Unsubscribe { return this.subscribe('!ticker@arr', cb); }
	ticker(market: string, cb: (t: WsTicker) => void): Unsubscribe { return this.subscribe(`${pairName(market)}@ticker`, cb); }
	/** Sent on every change, without a first snapshot: load `client.depth()` once as well. */
	depth(market: string, cb: (d: WsDepth) => void): Unsubscribe { return this.subscribe(`${pairName(market)}@depth`, cb); }
	trades(market: string, cb: (t: WsTrade) => void): Unsubscribe { return this.subscribe(`${pairName(market)}@trade`, cb); }
	candles(market: string, interval: Interval, cb: (k: WsKline) => void): Unsubscribe {
		if (!INTERVALS.has(interval)) throw invalid(`interval must be one of ${[...INTERVALS].join(', ')}`);
		return this.subscribe(`${pairName(market)}@kline_${interval}`, cb);
	}
	/** Order updates of your wallet. Needs a login; without one an `unauthorized` error event is emitted. */
	orders(address: string, cb: (e: WsUserEvent) => void): Unsubscribe { return this.subscribe(`${address.toLowerCase()}@orders`, cb); }

	/** Subscribe to a stream by name, for example "BNBUSDT@depth". */
	subscribe(name: string, cb: Handler): Unsubscribe {
		const stream = normalize(name);
		if (this.closed) throw new OxlyError('stream_closed', 'this stream was closed, create a new one');
		let set = this.handlers.get(stream);
		if (!set) {
			this.handlers.set(stream, (set = new Set()));
			if (this.ready) this.request('SUBSCRIBE', [stream]);
		}
		const entry: Handler = (d) => cb(d);
		set.add(entry);
		this.connect();
		return () => {
			const s = this.handlers.get(stream);
			if (!s?.delete(entry) || s.size) return;
			this.handlers.delete(stream);
			if (this.ready) this.request('UNSUBSCRIBE', [stream]);
		};
	}

	/** Close for good. */
	close(): void {
		this.closed = true;
		this.handlers.clear();
		clearTimeout(this.retryTimer);
		this.drop();
	}

	private connect(): void {
		if (this.closed || this.ws || this.connecting || this.retryTimer) return;
		this.connecting = true;
		const gen = ++this.generation;
		void (async () => {
			try {
				const token = typeof this.o.token === 'function' ? await this.o.token() : this.o.token;
				if (this.closed || gen !== this.generation) return;
				const WS = this.o.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
				if (!WS) {
					this.closed = true;
					this.emit('error', new OxlyError('no_websocket', 'this runtime has no WebSocket: install "ws" and pass stream({ WebSocket })'));
					return;
				}
				const url = new URL(this.o.url);
				if (token) url.searchParams.set('token', token);
				const ws = new WS(url.toString());
				this.ws = ws;
				ws.onopen = () => { if (this.ws === ws) this.onOpen(); };
				ws.onmessage = (e) => { if (this.ws === ws) this.onMessage(String(e.data)); };
				ws.onerror = () => { if (this.ws === ws) this.emit('error', new OxlyError('network_error', 'WebSocket connection failed')); };
				ws.onclose = () => { if (this.ws === ws) this.lost(); };
				this.lastMessage = Date.now();
				this.startHeartbeat();
			} catch (cause) {
				this.emit('error', new OxlyError('network_error', 'cannot open the WebSocket', { cause }));
				this.lost();
			} finally {
				this.connecting = false;
			}
		})();
	}

	private onOpen(): void {
		this.ready = true;
		this.lastMessage = Date.now();
		this.request('SUBSCRIBE', [...this.handlers.keys()]);
		this.emit('open');
		if (this.opened) this.emit('reconnect');
		this.opened = true;
	}

	private onMessage(text: string): void {
		this.lastMessage = Date.now();
		this.attempts = 0;
		let m: { stream?: string; data?: unknown; id?: number; code?: number; msg?: string };
		try { m = parseJson(text); } catch { return; }
		if (m.stream) {
			for (const h of [...(this.handlers.get(m.stream) ?? [])]) {
				try { h(m.data); } catch (cause) { this.emit('error', new OxlyError('handler_error', `a ${m.stream} handler failed`, { cause })); }
			}
			return;
		}
		if (typeof m.id === 'number') {
			const streams = this.pending.get(m.id);
			this.pending.delete(m.id);
			if (m.code !== undefined) this.emit('error', new OxlyError(m.code === 3 ? 'unauthorized' : 'subscribe_failed', m.msg, { details: { streams } }));
		}
	}

	/** Split into requests below the server's message size limit. */
	private request(method: 'SUBSCRIBE' | 'UNSUBSCRIBE' | 'LIST_SUBSCRIPTIONS', params: string[]): void {
		const send = (p: string[]) => {
			const id = this.nextId++;
			if (method === 'SUBSCRIBE') this.pending.set(id, p);
			try { this.ws?.send(JSON.stringify({ method, params: p, id })); } catch { /* onclose follows */ }
		};
		if (method === 'LIST_SUBSCRIPTIONS') return send([]);
		let part: string[] = [];
		let size = 0;
		for (const s of params) {
			if (part.length && size + s.length + 3 > MAX_REQUEST) { send(part); part = []; size = 0; }
			part.push(s);
			size += s.length + 3;
		}
		if (part.length) send(part);
	}

	/** Browsers hide ping frames, so ask for the subscription list and reconnect when nothing comes back. */
	private startHeartbeat(): void {
		clearInterval(this.beat);
		const every = this.o.heartbeat ?? 25_000;
		this.beat = setInterval(() => {
			if (Date.now() - this.lastMessage > every * 2) {
				this.emit('error', new OxlyError('timeout', 'the WebSocket went silent, reconnecting'));
				this.lost();
			} else if (this.ready) this.request('LIST_SUBSCRIPTIONS', []);
		}, every);
	}

	private drop(): void {
		clearInterval(this.beat);
		const ws = this.ws;
		const wasReady = this.ready;
		this.ws = undefined;
		this.ready = false;
		this.generation++;
		this.pending.clear();
		if (ws) {
			ws.onopen = ws.onmessage = ws.onclose = null;
			ws.onerror = () => {}; // `ws` raises an error when a connecting socket is closed
			try { ws.close(); } catch { /* already closed */ }
		}
		if (wasReady) this.emit('close');
	}

	private lost(): void {
		this.drop();
		if (this.closed || this.retryTimer) return;
		const wait = Math.min(this.o.maxBackoff ?? 30_000, 500 * 2 ** Math.min(this.attempts++, 10)) * (0.5 + Math.random() / 2);
		this.retryTimer = setTimeout(() => { this.retryTimer = undefined; if (this.handlers.size) this.connect(); }, wait);
	}

	private emit<K extends keyof Events>(event: K, ...args: Parameters<Events[K]>): void {
		for (const cb of [...this.listeners[event]]) {
			try { (cb as (...a: unknown[]) => void)(...args); } catch { /* a listener must not break the stream */ }
		}
	}
}

/** Messages always carry the normalized name, and one bad name would make the server refuse a whole request. */
function normalize(name: string): string {
	if (name === '!ticker@arr') return name;
	const at = name.lastIndexOf('@');
	const type = name.slice(at + 1);
	if (at > 0 && type === 'orders') return name.toLowerCase();
	if (at > 0 && (['ticker', 'trade', 'depth'].includes(type) || (type.startsWith('kline_') && INTERVALS.has(type.slice(6))))) return `${pairName(name.slice(0, at))}@${type}`;
	throw invalid(`"${name}" is not a stream name`);
}
