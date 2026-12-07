export type DetailReadCoordinate = Readonly<{
	snapshotEventSeq?: number;
}>;

export function detailCoordinateQuerySuffix(
	coordinate: DetailReadCoordinate = {},
): string {
	return coordinate.snapshotEventSeq === undefined
		? ""
		: `?snapshot_event_seq=${coordinate.snapshotEventSeq}`;
}

export function detailCoordinateQueryKey(
	coordinate: DetailReadCoordinate = {},
): "latest" | `event:${number}` {
	return coordinate.snapshotEventSeq === undefined
		? "latest"
		: `event:${coordinate.snapshotEventSeq}`;
}

export function detailCoordinateTabSuffix(
	coordinate: DetailReadCoordinate = {},
): "" | `:event:${number}` {
	return coordinate.snapshotEventSeq === undefined
		? ""
		: `:event:${coordinate.snapshotEventSeq}`;
}

export function isValidDetailSnapshotEventSeq(value: unknown): boolean {
	return (
		value === undefined ||
		(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
	);
}
