export function stableCompare(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function sortedJson(value: unknown): string {
	return JSON.stringify(normalize(value));
}

export function normalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => normalize(item));
	if (value && typeof value === "object") {
		const input = value as Record<string, unknown>;
		const output = Object.create(null) as Record<string, unknown>;
		for (const key of Object.keys(input).sort(stableCompare)) {
			const item = input[key];
			if (item !== undefined) {
				Object.defineProperty(output, key, {
					value: normalize(item),
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
		return output;
	}
	return value;
}
