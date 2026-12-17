/**
 * JSON.parse that never loses precision: integers outside the safe range become strings.
 * The API sends a few database ids above 2^53 as JSON numbers.
 */
export function parseJson<T = unknown>(text: string): T {
	let out = '';
	let last = 0;
	for (let i = 0; i < text.length; ) {
		const c = text[i]!;
		if (c === '"') {
			i++;
			while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
			i++;
		} else if (c === '-' || (c >= '0' && c <= '9')) {
			const start = i++;
			while (i < text.length && /[0-9.eE+-]/.test(text[i]!)) i++;
			const num = text.slice(start, i);
			if (/^-?\d+$/.test(num) && !Number.isSafeInteger(Number(num))) {
				out += text.slice(last, start) + '"' + num + '"';
				last = i;
			}
		} else i++;
	}
	return JSON.parse(out + text.slice(last)) as T;
}

/** JSON.stringify with bigint → decimal string, the format the API expects. */
export const toJson = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
