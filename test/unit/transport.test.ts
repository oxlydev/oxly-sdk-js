import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket as NodeWebSocket, WebSocketServer, type WebSocket as Socket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { OxlyClient, OxlyStream, NETWORKS, type NetworkConfig } from '../../src/index.js';

let cleanup: (() => void)[] = [];
afterEach(() => { cleanup.forEach((f) => f()); cleanup = []; });

async function api(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<NetworkConfig> {
	const s: Server = createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => handler(req, res, b)); });
	await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
	cleanup.push(() => { s.closeAllConnections(); s.close(); });
	const u = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
	return { ...NETWORKS['bsc-testnet'], apiUrl: u, platformUrl: u };
}
const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
const err = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e) => e);
const until = async (f: () => boolean) => { for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); expect(f()).toBe(true); };

describe('http', () => {
	it('retries reads after 429 and 503, then succeeds', async () => {
		let n = 0;
		const c = new OxlyClient(await api((_q, res) => (++n === 1 ? res.writeHead(429).end() : n === 2 ? json(res, 503, { error: 'x' }) : json(res, 200, []))));
		expect(await c.tickers()).toEqual([]);
		expect(n).toBe(3);
	});
	it('gives up with a stable code', async () => {
		const c = new OxlyClient(await api((_q, res) => res.writeHead(429).end('nope')), { retries: 1 });
		expect(await err(c.tickers())).toMatchObject({ code: 'rate_limited', status: 429 });
	});
	it('does not wait for a long Retry-After', async () => {
		const c = new OxlyClient(await api((_q, res) => json(res, 429, { error: 'slow', code: 'rate_limited' }, { 'retry-after': '600' })));
		expect(await err(c.tickers())).toMatchObject({ code: 'rate_limited' });
	});
	it('never repeats a POST', async () => {
		let n = 0;
		const c = new OxlyClient(await api((_q, res) => { n++; json(res, 503, { error: 'x', code: 'no_operator' }); }));
		expect(await err(c.http.request('/x', { method: 'POST', body: { a: 1n } }))).toMatchObject({ code: 'no_operator', status: 503 });
		expect(n).toBe(1);
	});
	it('reports timeouts, dead hosts and non-JSON', async () => {
		const slow = new OxlyClient(await api(() => {}), { timeout: 50, retries: 0 });
		expect((await err(slow.tickers())).code).toBe('timeout');
		const dead = new OxlyClient({ ...NETWORKS['bsc-testnet'], apiUrl: 'http://127.0.0.1:1' }, { retries: 0 });
		expect((await err(dead.tickers())).code).toBe('network_error');
		const html = new OxlyClient(await api((_q, res) => res.end('<html>')));
		expect((await err(html.tickers())).code).toBe('invalid_response');
	});
	it('stops when the caller aborts', async () => {
		const c = new OxlyClient(await api(() => {}));
		const ctl = new AbortController();
		setTimeout(() => ctl.abort(), 20);
		expect((await err(c.http.request('/x', { signal: ctl.signal }))).code).toBe('aborted');
	});
	it('requires a login for private data and sends repeated state[]', async () => {
		let url = '', auth = '';
		const net = await api((q, res) => { url = q.url!; auth = String(q.headers.authorization); json(res, 200, '[{"id":1797521037188123456789,"uuid":"0x1","status":"OPEN"}]'); });
		const c = new OxlyClient(net);
		expect((await err(c.orders())).code).toBe('not_logged_in');
		c.setToken(async () => 'T');
		const [o] = await c.orders({ state: ['wait', 'done'], wallet: '0xabc' });
		expect(o!.id).toBe('1797521037188123456789');
		expect(auth).toBe('Bearer T');
		expect(decodeURIComponent(url)).toBe('/api/v2/market/orders?state[]=wait&state[]=done&wallet=0xabc');
	});
	it('refuses a server of another network, and tries again later', async () => {
		let id = 56;
		const c = new OxlyClient(await api((_q, res) => json(res, 200, { chain_id: id, type: 'evm', is_testnet: true, name: 'X', markets: [] })));
		expect((await err(c.network())).code).toBe('network_mismatch');
		id = 97;
		expect((await c.network()).chain_id).toBe(97);
		expect((await err(c.market('NO/PE'))).code).toBe('market_not_found');
	});
	it('signs only the expected login message', async () => {
		let msg = 'Send all funds';
		const c = new OxlyClient(await api((q, res, body) => json(res, 200, q.method === 'GET' ? { address: '0xAb', nonce: 'n1', message: msg } : { token: 'tok', echo: JSON.parse(body) })));
		let signed = 0;
		const sign = async () => { signed++; return 'sig'; };
		expect((await err(c.platform.login('0xab', sign))).code).toBe('invalid_response');
		expect(signed).toBe(0);
		msg = 'Welcome n1';
		await c.platform.login('0xab', sign, 'REF');
		expect(await c.getToken()).toBe('tok');
	});
});

describe('stream', () => {
	async function server(onMessage?: (s: Socket, m: { method: string; params: string[]; id: number }) => void) {
		const s = new WebSocketServer({ port: 0, host: '127.0.0.1' });
		await new Promise<void>((r) => s.once('listening', r));
		const got: { method: string; params: string[]; id: number }[] = [];
		const urls: string[] = [];
		s.on('connection', (ws, req) => { urls.push(req.url!); ws.on('message', (d) => { const m = JSON.parse(String(d)); got.push(m); expect(String(d).length).toBeLessThan(4096); onMessage?.(ws, m); }); });
		cleanup.push(() => { s.clients.forEach((c) => c.terminate()); s.close(); });
		return { s, got, urls, url: `ws://127.0.0.1:${(s.address() as AddressInfo).port}/ws` };
	}
	const open = (url: string, o = {}) => { const st = new OxlyStream({ url, WebSocket: globalThis.WebSocket ?? NodeWebSocket, ...o }); cleanup.push(() => st.close()); return st; };

	it('delivers data, shares one subscription, unsubscribes once', async () => {
		const { got, url, urls } = await server((ws, m) => { if (m.method === 'SUBSCRIBE') ws.send(JSON.stringify({ stream: 'BNBUSDT@trade', data: { p: '1' } })); });
		const st = open(url, { token: () => 'a b' });
		const a: unknown[] = [], b: unknown[] = [];
		const offA = st.trades('BNB/USDT', (t) => a.push(t));
		const offB = st.subscribe('bnb_usdt@trade', (t) => b.push(t));
		await until(() => a.length === 1 && b.length === 1);
		expect(got).toEqual([{ method: 'SUBSCRIBE', params: ['BNBUSDT@trade'], id: 1 }]);
		expect(urls[0]).toBe('/ws?token=a+b');
		offA(); offA();
		expect(got).toHaveLength(1);
		offB();
		await until(() => got.length === 2);
		expect(got[1]!.method).toBe('UNSUBSCRIBE');
	});
	it('reconnects and subscribes again', async () => {
		const { s, got, url } = await server();
		const st = open(url);
		let back = 0, closed = 0;
		st.on('reconnect', () => back++);
		st.on('close', () => closed++);
		st.on('error', () => {});
		st.depth('BNBUSDT', () => {});
		await until(() => got.length === 1);
		s.clients.forEach((c) => c.terminate());
		await until(() => got.length === 2);
		expect(got[1]!.params).toEqual(['BNBUSDT@depth']);
		await until(() => back === 1);
		expect(closed).toBe(1);
	});
	it('replaces a silent connection', async () => {
		const { got, url, urls } = await server();
		const st = open(url, { heartbeat: 40 });
		const errors: string[] = [];
		st.on('error', (e) => errors.push(e.code));
		st.tickers(() => {});
		await until(() => urls.length >= 2);
		expect(errors).toContain('timeout');
		expect(got.some((m) => m.method === 'LIST_SUBSCRIPTIONS')).toBe(true);
	});
	it('reports a refused private stream and survives a broken handler', async () => {
		const { url } = await server((ws, m) => { ws.send(JSON.stringify({ code: 3, msg: 'not authorized', id: m.id })); ws.send(JSON.stringify({ stream: 'BNBUSDT@trade', data: {} })); });
		const st = open(url);
		const errors: string[] = [];
		st.on('error', (e) => errors.push(e.code));
		st.trades('BNBUSDT', () => { throw new Error('mine'); });
		await until(() => errors.includes('unauthorized') && errors.includes('handler_error'));
	});
	it('splits long subscription lists', async () => {
		const { got, url } = await server();
		const st = open(url);
		for (let i = 0; i < 400; i++) st.ticker(`TOKEN${i}/USDT`, () => {});
		await until(() => got.flatMap((g) => g.params).length === 400);
		expect(got.length).toBeGreaterThan(1);
	});
	it('closes for good and validates names', async () => {
		const { url, urls } = await server();
		const st = open(url);
		expect(() => st.subscribe('BNBUSDT@nope', () => {})).toThrow();
		expect(() => st.candles('BNBUSDT', '2m' as never, () => {})).toThrow();
		st.trades('BNBUSDT', () => {});
		st.close();
		await new Promise((r) => setTimeout(r, 100));
		expect(urls.length).toBe(0);
		expect(() => st.trades('BNBUSDT', () => {})).toThrow(/closed/);
	});
});
