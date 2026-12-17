import { OxlyError } from './errors.js';
import type { HttpClient, RequestOptions } from './http.js';
import type { PlatformNetwork, PlatformUser, Session } from './types.js';

/** Signs the login text. EVM: `personal_sign` → 0x hex. Solana: `signMessage` → base58. */
export type MessageSigner = (message: string) => Promise<string>;

interface Nonce { address: string; nonce: string; message: string }

/** Login, account and news. One login is valid on every network of the same environment. */
export class OxlyPlatform {
	constructor(private readonly http: HttpClient, private readonly onToken: (token: string) => void) {}

	/** Sign in with a wallet. The token is valid for 24 hours and is stored in the client. No transaction, no gas. */
	async login(address: string, sign: MessageSigner, referralCode?: string): Promise<Session> {
		const n = await this.http.request<Nonce>('/api/v2/auth/nonce', { query: { address } });
		const signature = await sign(checked(n, address));
		const s = await this.http.request<Session>('/api/v2/auth/verify', {
			method: 'POST', body: { address, signature, ...(referralCode ? { referral_code: referralCode } : {}) },
		});
		this.onToken(s.token);
		return s;
	}

	me(): Promise<PlatformUser> { return this.http.request('/api/v2/user/me', { auth: true }); }

	/** Add another wallet (EVM or Solana) to the logged-in account. `sign` is the new wallet's signer. */
	async linkWallet(address: string, sign: MessageSigner): Promise<Session> {
		const n = await this.http.request<Nonce>('/api/v2/user/wallets/nonce', { auth: true, query: { address } });
		const signature = await sign(checked(n, address));
		const s = await this.http.request<Session>('/api/v2/user/wallets', { method: 'POST', auth: true, body: { address, signature } });
		this.onToken(s.token);
		return s;
	}

	async unlinkWallet(address: string): Promise<Session> {
		const s = await this.http.request<Session>(`/api/v2/user/wallets/${encodeURIComponent(address)}`, { method: 'DELETE', auth: true });
		this.onToken(s.token);
		return s;
	}

	/** All networks of this environment with their addresses. */
	networks(): Promise<PlatformNetwork[]> { return this.http.request('/api/v2/public/blockchains'); }
	stats(): Promise<{ volume_24h_usd: string; liquidity_usd: string; trades_24h: number; markets: number; timestamp: number; networks: Record<string, unknown>[] }> {
		return this.http.request('/api/v2/public/stats');
	}

	/** Any other platform endpoint (news, staking, listing, launchpad, airdrop). */
	request<T = unknown>(path: string, options?: RequestOptions): Promise<T> { return this.http.request<T>(path, options); }
}

/** Refuse to sign anything that is not the login text for this nonce. */
function checked(n: Nonce, address: string): string {
	if (typeof n.message !== 'string' || !n.nonce || !n.message.includes(n.nonce) || n.address.toLowerCase() !== address.toLowerCase())
		throw new OxlyError('invalid_response', 'the server sent an unexpected login message');
	return n.message;
}
