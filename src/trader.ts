import type { Side } from './market.js';
import type { Hex } from './order-id.js';
import type { Numeric } from './units.js';

/** The same order request works on every network. */
export interface OrderRequest {
	/** "BNB/USDT", "BNB_USDT" or "bnbusdt". */
	market: string;
	side: Side;
	/** Human string ("650.25") or raw integer (bigint). Quote per one base token. */
	price: Numeric;
	/** Human string ("0.1") or raw integer (bigint). In base tokens. */
	amount: Numeric;
	/** Seconds until the order expires. Default 30 days, maximum 365 days. */
	expiresIn?: number;
	/** Only needed to reproduce an order id. Default: unique. */
	nonce?: bigint;
}

export interface PlacedOrder {
	/** On-chain order id, `chain_order_id` in the API. */
	orderId: Hex;
	txHash: string;
	market: string;
	side: Side;
	price: bigint;
	amount: bigint;
	nonce: bigint;
	/** Unix seconds. */
	expiresAt: bigint;
}
