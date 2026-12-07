/** End index of the longest prefix of `text` from `from` within `limit` UTF-8 bytes, never splitting a UTF-8 character. */
export function prefixEndWithinBytes(text: string, from: number, limit: number): number {
	let bytes = 0;
	let index = from;
	while (index < text.length) {
		const width = codePointWidth(text, index);
		if (bytes + width.bytes > limit) break;
		bytes += width.bytes;
		index += width.units;
	}
	return index;
}

/** Start index after dropping at least `dropBytes` UTF-8 bytes from the front, never splitting a UTF-8 character. */
export function suffixStartWithinBytes(text: string, dropBytes: number): number {
	let dropped = 0;
	let index = 0;
	while (index < text.length && dropped < dropBytes) {
		const width = codePointWidth(text, index);
		dropped += width.bytes;
		index += width.units;
	}
	return index;
}

function codePointWidth(text: string, index: number): { bytes: number; units: number } {
	const code = text.charCodeAt(index);
	if (code < 0x80) return { bytes: 1, units: 1 };
	if (code < 0x800) return { bytes: 2, units: 1 };
	if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
		const next = text.charCodeAt(index + 1);
		if (next >= 0xdc00 && next <= 0xdfff) return { bytes: 4, units: 2 };
	}
	return { bytes: 3, units: 1 };
}

export function utf8ByteLength(text: string): number {
	let bytes = 0;
	for (let index = 0; index < text.length; ) {
		const width = codePointWidth(text, index);
		bytes += width.bytes;
		index += width.units;
	}
	return bytes;
}

export function utf8PrefixWithinByteLimit(
	text: string,
	maxBytes: number,
): { text: string; bytes: number } {
	if (maxBytes <= 0) return { text: "", bytes: 0 };
	const prefix = text.slice(0, prefixEndWithinBytes(text, 0, maxBytes));
	return { text: prefix, bytes: utf8ByteLength(prefix) };
}
