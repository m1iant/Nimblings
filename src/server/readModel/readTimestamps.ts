/** The `updated_at` a read page reports when nothing in it has a timestamp. */
export const EPOCH_TIMESTAMP = "1970-01-01T00:00:00.000Z";

/** The greatest ISO timestamp, never earlier than EPOCH_TIMESTAMP. */
export function latestTimestamp(values: readonly string[]): string {
	return values.reduce(
		(latest, value) => (value > latest ? value : latest),
		EPOCH_TIMESTAMP,
	);
}
