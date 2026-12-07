/**
 * "Did you mean …" candidates for an unknown id, shared by every model-facing
 * error that names a missing node, tool, Teammate, pin or field. Tier 0: one
 * id contains the other (both at least 4 characters); tier 1: they share a
 * word such as "review"; tier 2: a small edit distance. Closer first within a tier.
 */
export function nearestNames(unknown: string, known: readonly string[], limit = 3): string[] {
	const tokens = (value: string) => value.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 4);
	const tier = (id: string, candidate: string, distance: number): number | undefined => {
		const a = id.toLowerCase();
		const b = candidate.toLowerCase();
		if (a.length >= 4 && b.length >= 4 && (b.includes(a) || a.includes(b))) return 0;
		if (tokens(candidate).some((token) => a.includes(token)) || tokens(id).some((token) => b.includes(token))) return 1;
		if (distance <= Math.max(3, Math.floor(id.length * 0.4))) return 2;
		return undefined;
	};
	return known
		.filter((candidate, index) => known.indexOf(candidate) === index && candidate !== unknown)
		.map((candidate) => {
			const distance = editDistance(unknown.toLowerCase(), candidate.toLowerCase());
			return { candidate, distance, tier: tier(unknown, candidate, distance) };
		})
		.filter((entry): entry is { candidate: string; distance: number; tier: number } => entry.tier !== undefined)
		.sort((a, b) => a.tier - b.tier || a.distance - b.distance)
		.slice(0, limit)
		.map(({ candidate }) => candidate);
}

/** "Closest existing: a → b or c; d → e. " for several unknown ids, or "" when nothing is close. */
export function nearestHint(unknown: readonly string[], known: readonly string[]): string {
	const hints = unknown
		.map((id) => { const close = nearestNames(id, known); return close.length ? `${id} → ${close.join(" or ")}` : undefined; })
		.filter(Boolean);
	return hints.length ? `Closest existing: ${hints.join("; ")}. ` : "";
}

/** " (did you mean x?)" / " (did you mean x or y?)" or "" — a suffix for one unknown name. */
export function didYouMean(unknown: string, known: readonly string[]): string {
	const close = nearestNames(unknown, known, 2);
	return close.length ? ` (did you mean ${close.join(" or ")}?)` : "";
}

export function editDistance(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length || !b.length) return Math.max(a.length, b.length);
	let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++)
			current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		previous = current;
	}
	return previous[b.length]!;
}
