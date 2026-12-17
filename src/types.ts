/**
 * Shapes of the REST API. Every price and amount is a raw on-chain integer as a string:
 * prices in the smallest quote unit per one whole base token, amounts in the smallest base unit.
 * Convert with `Market.formatPrice` / `Market.formatAmount`.
 */
export interface ApiToken {
	id: string;
	symbol: string;
	name: string;
	/** Zero address = native coin (EVM). Base58 mint on Solana. */
	address: string;
	contract_address: string | null;
	decimals: number;
	precision: number;
	icon_url: string;
}

export interface ApiCurrency extends ApiToken {
	description: string;
	homepage: string;
	price: string;
	/** Last price against a stablecoin in plain USD, "0" when unknown. */
	usd_price: string;
	can_deposit: boolean;
	can_withdraw: boolean;
	min_withdraw: string;
	explorer_transaction: string;
	explorer_address: string;
	type: string;
	position: number;
	min_confirmations: number;
	network_key: string;
}

export interface ApiMarket {
	id: string;
	symbol: string;
	name: string;
	base_unit: string;
	quote_unit: string;
	min_price: string;
	max_price: string;
	min_amount: string;
	min_quote_amount: string;
	amount_precision: number;
	price_precision: number;
	state: 'active' | 'disabled';
	created_at_block: number;
	base_currency: ApiToken;
	quote_currency: ApiToken;
}

export interface NetworkInfo {
	key: string;
	name: string;
	type: 'evm' | 'solana';
	chain_id: number;
	is_testnet: boolean;
	explorer_url: string;
	/** Append to every explorer link ("?cluster=devnet" on Solana devnet). */
	explorer_query: string;
	rpc_urls: string[];
	api_url: string;
	ws_url: string;
	icon_url: string;
	native_currency: { symbol: string; name: string; decimals: number; address: string };
	start_block: number;
	contracts: { oxly: string; relayer?: string; oxly_token?: string; gas_staking?: string; config?: string; event_authority?: string } & Record<string, string | undefined>;
	features: { relay: boolean; gas_staking_discount: boolean };
	currencies: ApiCurrency[];
	markets: ApiMarket[];
}

export interface Ticker {
	market_id: string;
	symbol: string;
	base_unit: string;
	quote_unit: string;
	base_name: string;
	base_icon_url: string;
	/** "0" while the market has no trades. */
	last: string;
	prev_close: string;
	high: string;
	low: string;
	/** 24 h quote volume. */
	amount: string;
	/** 24 h base volume. */
	volume: string;
	price_change_percent: string;
}

/** [price, amount, cumulative amount] */
export type DepthLevel = [price: string, amount: string, cumulative: string];
export interface Depth { market_id: string; timestamp: number; bids: DepthLevel[]; asks: DepthLevel[] }

export interface PublicTrade {
	id: string;
	price: string;
	amount: string;
	/** Quote value. */
	total: string;
	taker_type: 'buy' | 'sell';
	tx_hash: string;
	created_at: string;
}

export interface Candle { time: number; open: string; high: string; low: string; close: string; volume: string }

export interface Fees {
	maker_fee_bps: number;
	taker_fee_bps: number;
	maker_fee_rate: string;
	taker_fee_rate: string;
	amm_fee_bps: number;
	/** Only when a trader address was given. */
	trader?: string;
	discount_bps?: number;
	discounted_maker_fee_bps?: number;
	discounted_taker_fee_bps?: number;
	discounted_maker_fee_rate?: string;
	discounted_taker_fee_rate?: string;
}

export type OrderStatus = 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED';

export interface UserOrder {
	/** Unique order key of the API. Equal to `chain_order_id` on EVM, different on Solana. */
	uuid: string;
	uuid_bytes32: string;
	/** Database id, as a string because it can exceed 2^53. Use `uuid` as the key. */
	id: string;
	/** The id computed by the SDK before sending. */
	chain_order_id: string;
	market: string;
	side: 'buy' | 'sell';
	ord_type: 'limit';
	state: 'wait' | 'done' | 'cancel';
	status: OrderStatus;
	price: string;
	/** Average fill price, "0" while nothing is filled. */
	avg_price: string;
	origin_volume: string;
	remaining_volume: string;
	executed_volume: string;
	executed_quote: string;
	maker_fee: string;
	taker_fee: string;
	trades_count: number;
	escrow_tx_hash: string;
	escrow_status: string;
	refund_tx_hash: string | null;
	refund_status: string | null;
	cancel_tx_hash: string | null;
	expires_at: string | null;
	/** On-chain sequence number in the market: the lower one is the maker. */
	seq: number | null;
	/** Solana only: position in the book account. */
	slot: number | null;
	close_reason: 'evicted' | 'expired' | null;
	created_at: string;
	updated_at: string;
}

export interface UserTrade {
	id: string;
	market: string;
	price: string;
	amount: string;
	total: string;
	side: 'buy' | 'sell';
	taker_type: 'buy' | 'sell';
	fee: string;
	fee_amount: string;
	fee_currency: string;
	order_id: string;
	order_uuid: string;
	settlement_tx_hash: string;
	settlement_status: string;
	created_at: string;
}

export interface LockedAsset { currency: string; address: string; decimals: number; locked: string; order_count: number }
export interface Claim { market: string; currency: string; address: string; decimals: number; amount: string }

export interface PlatformUser {
	id: number;
	username: string | null;
	referral_code: string;
	referred_by: string | null;
	role: string;
	status: string;
	created_at: string;
	last_login_at: string;
	wallets: { address: string; type: 'evm' | 'solana'; created_at: string; last_login_at: string | null }[];
}
export interface Session { token: string; expires_at: string; address: string; user: PlatformUser }

export type PlatformNetwork = Omit<NetworkInfo, 'currencies' | 'markets'> & { service: string; market_count: number; available: boolean };
