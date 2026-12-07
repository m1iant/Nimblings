/** A detail route's `snapshot_event_seq`: absent, or a nonnegative safe integer. */
export function isValidSnapshotEventSeq(value: number | undefined): boolean {
	return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

/** The point in the event log a Message, Command, or Artifact detail is read at. */
export function detailViewBoundary(snapshotEventSeq: number | undefined) {
	return snapshotEventSeq === undefined
		? ({ kind: "current_latest" } as const)
		: ({ kind: "event_snapshot", event_seq: snapshotEventSeq } as const);
}
