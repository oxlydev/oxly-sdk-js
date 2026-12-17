import { OxlyError, invalid } from './errors.js';
import type { ApiMarket } from './types.js';
import { askValue, bidEscrow, formatUnits, toRaw, type Numeric } from './units.js';

export type Side = 'buy' | 'sell';

/** "BNB/USDT", "BNB_USDT", "bnb-usdt" → "bnbusdt", the market id of the REST API. */
export function marketId(market: string): string {
	const id = market.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
	if (!id) throw invalid(`"${market}" is not a market name`);
	return id;
}

/** "BNB/USDT" → "BNBUSDT", the pair name of the WebSocket streams. */
export const pairName = (market: string): string => marketId(market).toUpperCase();

export interface MarketToken { symbol: string; name: string; address: string; decimals: number }

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

/** Trading rules of one market, with exact conversions between human values and raw on-chain integers. */
export class Market {
	readonly id: string;
	readonly symbol: string;
	readonly pair: string;
	readonly active: boolean;
	readonly base: MarketToken;
	readonly quote: MarketToken;
	readonly pricePrecision: number;
	readonly amountPrecision: number;
	/** Smallest price step, in raw quote units. */
	readonly priceTick: bigint;
	/** Smallest amount step, in raw base units. */
	readonly amountTick: bigint;
	readonly minAmount: bigint;
	readonly minQuoteAmount: bigint;

	constructor(m: ApiMarket) {
		const token = (t: ApiMarket['base_currency']): MarketToken => ({ symbol: t.symbol, name: t.name, address: t.address, decimals: t.decimals });
		this.id = m.id;
		this.symbol = m.symbol;
		this.pair = pairName(m.symbol);
		this.active = m.state === 'active';
		this.base = token(m.base_currency);
		this.quote = token(m.quote_currency);
		this.pricePrecision = m.price_precision;
		this.amountPrecision = m.amount_precision;
		this.priceTick = 10n ** BigInt(this.quote.decimals - m.price_precision);
		this.amountTick = 10n ** BigInt(this.base.decimals - m.amount_precision);
		this.minAmount = BigInt(m.min_amount);
		this.minQuoteAmount = BigInt(m.min_quote_amount);
	}

	parsePrice(v: Numeric): bigint { return toRaw(v, this.quote.decimals); }
	parseAmount(v: Numeric): bigint { return toRaw(v, this.base.decimals); }
	formatPrice(raw: bigint | string): string { return formatUnits(raw, this.quote.decimals); }
	formatAmount(raw: bigint | string): string { return formatUnits(raw, this.base.decimals); }
	formatQuote(raw: bigint | string): string { return formatUnits(raw, this.quote.decimals); }

	/** Round a price to a valid tick: "down" is safe for buying, "up" for selling. */
	roundPrice(v: Numeric, direction: 'down' | 'up' = 'down'): bigint { return round(this.parsePrice(v), this.priceTick, direction); }
	/** Round an amount down to a valid lot. */
	roundAmount(v: Numeric, direction: 'down' | 'up' = 'down'): bigint { return round(this.parseAmount(v), this.amountTick, direction); }

	/** What the order locks: quote for a buy, base for a sell. */
	escrow(side: Side, price: bigint, amount: bigint): bigint {
		return side === 'buy' ? bidEscrow(amount, price, this.base.decimals) : amount;
	}

	/**
	 * Check an order against the same rules as the contract and throw an OxlyError with the contract's error name.
	 * `chain` selects the integer size: u128 on EVM, u64 on Solana.
	 */
	validate(side: Side, price: bigint, amount: bigint, chain: 'evm' | 'solana' = 'evm'): void {
		if (side !== 'buy' && side !== 'sell') throw invalid('side must be "buy" or "sell"');
		const fail = (code: string, msg: string): never => { throw new OxlyError(code, msg); };
		const max = chain === 'solana' ? U64_MAX : U128_MAX;
		if (!this.active) fail('MarketNotActive', `${this.symbol} is not active`);
		if (price <= 0n) fail('ZeroPrice', 'price must be greater than 0');
		if (amount <= 0n) fail('ZeroAmount', 'amount must be greater than 0');
		if (price > max) fail('PriceOverflow', 'price is too large');
		if (amount > max) fail('AmountOverflow', 'amount is too large');
		if (price % this.priceTick !== 0n) fail('InvalidPricePrecision', `price must be a multiple of ${this.formatPrice(this.priceTick)} ${this.quote.symbol}`);
		if (amount % this.amountTick !== 0n) fail('InvalidAmountPrecision', `amount must be a multiple of ${this.formatAmount(this.amountTick)} ${this.base.symbol}`);
		if (amount < this.minAmount) fail('AmountBelowMinimum', `amount must be at least ${this.formatAmount(this.minAmount)} ${this.base.symbol}`);
		const value = side === 'buy' ? bidEscrow(amount, price, this.base.decimals) : askValue(amount, price, this.base.decimals);
		if (value > max) fail('AmountOverflow', 'order value is too large');
		if (value < this.minQuoteAmount) fail('OrderValueBelowMinimum', `order value must be at least ${this.formatQuote(this.minQuoteAmount)} ${this.quote.symbol}`);
	}
}

function round(v: bigint, tick: bigint, direction: 'down' | 'up'): bigint {
	const down = v - (v % tick);
	return direction === 'down' || down === v ? down : down + tick;
}
