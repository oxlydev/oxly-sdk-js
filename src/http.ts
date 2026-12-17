import { OxlyError } from './errors.js';
import { parseJson, toJson } from './json.js';

export type TokenSource = string | null | undefined | (() => string | null | undefined | Promise<string | null | undefined>);

export interface HttpOptions {
	/** Milliseconds per attempt. Default 15000. */
	timeout?: number;
	/** Extra attempts after a 429, 502, 503, 504 or network failure. Only reads are repeated. Default 3. */
	retries?: number;
	fetch?: typeof globalThis.fetch;
}

export interface RequestOptions {
	method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
	query?: Record<string, string | number | boolean | readonly string[] | null | undefined>;
	body?: unknown;
	/** Send the login token. Fails with `not_logged_in` when there is none. */
	auth?: boolean;
	signal?: AbortSignal;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const RETRY = new Set([429, 502, 503, 504]);

export class HttpClient {
	constructor(readonly baseUrl: string, private readonly token: () => Promise<string | null>, private readonly opts: HttpOptions = {}) {}

	async request<T>(path: string, o: RequestOptions = {}): Promise<T> {
		const text = await this.text(path, o);
		if (text === '') return undefined as T;
		try { return parseJson<T>(text); } catch (cause) {
			throw new OxlyError('invalid_response', `${path}: the server did not answer with JSON`, { cause });
		}
	}

	async text(path: string, o: RequestOptions = {}): Promise<string> {
		const method = o.method ?? 'GET';
		const url = new URL(this.baseUrl.replace(/\/+$/, '') + path);
		for (const [k, v] of Object.entries(o.query ?? {})) {
			if (v === undefined || v === null) continue;
			if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
			else url.searchParams.set(k, String(v));
		}
		const headers: Record<string, string> = { Accept: 'application/json' };
		if (o.body !== undefined) headers['Content-Type'] = 'application/json';
		if (o.auth) {
			const t = await this.token();
			if (!t) throw new OxlyError('not_logged_in', 'this call needs a login: call login() first or pass a token');
			headers.Authorization = `Bearer ${t}`;
		}
		const init: RequestInit = { method, headers, body: o.body === undefined ? undefined : toJson(o.body) };
		const retries = method === 'GET' ? (this.opts.retries ?? 3) : 0;
		for (let attempt = 0; ; attempt++) {
			let error: OxlyError;
			let wait = 250 * 2 ** attempt * (1 + Math.random());
			try {
				const { res, text } = await this.once(url, init, o.signal);
				if (res.ok) return text;
				error = apiError(res.status, text, path);
				const after = Number(res.headers.get('retry-after'));
				if (!RETRY.has(res.status) || after > 60) throw error;
				if (after > 0) wait = after * 1000;
			} catch (e) {
				if (e instanceof OxlyError && e.code !== 'network_error' && e.code !== 'timeout') throw e;
				error = e as OxlyError;
			}
			if (attempt >= retries || o.signal?.aborted) throw error;
			await sleep(wait);
		}
	}

	private async once(url: URL, init: RequestInit, signal?: AbortSignal) {
		const ctl = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, this.opts.timeout ?? 15_000);
		const abort = () => ctl.abort();
		if (signal?.aborted) abort();
		signal?.addEventListener('abort', abort);
		try {
			const res = await (this.opts.fetch ?? globalThis.fetch)(url, { ...init, signal: ctl.signal });
			return { res, text: await res.text() };
		} catch (cause) {
			if (signal?.aborted) throw new OxlyError('aborted', 'request aborted', { cause });
			if (timedOut) throw new OxlyError('timeout', `${url.host} did not answer in time`, { cause });
			throw new OxlyError('network_error', `cannot reach ${url.host}`, { cause });
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener('abort', abort);
		}
	}
}

function apiError(status: number, text: string, path: string): OxlyError {
	let body: { error?: unknown; code?: unknown } | undefined;
	try { body = parseJson(text); } catch { /* 429 and proxy errors have no JSON body */ }
	const isObj = body !== null && typeof body === 'object';
	const code = isObj && typeof body!.code === 'string' && body!.code ? body!.code
		: status === 429 ? 'rate_limited' : status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : `http_${status}`;
	const msg = isObj && typeof body!.error === 'string' ? body!.error : `HTTP ${status}`;
	return new OxlyError(code, `${path}: ${msg}`, { status, details: isObj ? body : undefined });
}
