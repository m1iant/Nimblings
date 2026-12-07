export function uniqueVisibleToolObjectKey(
	base: string,
	existing: Readonly<Record<string, unknown>>,
): string {
	if (!Object.hasOwn(existing, base)) return base;
	let ordinal = 2;
	while (Object.hasOwn(existing, `${base} (${ordinal})`)) ordinal += 1;
	return `${base} (${ordinal})`;
}
