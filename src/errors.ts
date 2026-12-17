/**
 * Every error thrown by the SDK. `code` is stable and safe to switch on:
 * an API code (`rate_limited`, `invalid_signature`), a contract error name (`InvalidPricePrecision`,
 * `TooManyOrders`), or an SDK code (`network_error`, `timeout`, `invalid_argument`, …).
 */
export class OxlyError extends Error {
	readonly code: string;
	readonly status?: number;
	readonly details?: unknown;
	constructor(code: string, message?: string, opts: { status?: number; details?: unknown; cause?: unknown } = {}) {
		super(message ?? code, opts.cause === undefined ? undefined : { cause: opts.cause });
		this.name = 'OxlyError';
		this.code = code;
		this.status = opts.status;
		this.details = opts.details;
	}
}

export const invalid = (message: string) => new OxlyError('invalid_argument', message);
