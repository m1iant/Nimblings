export type FactViewBoundary =
	| { kind: "current_latest" }
	| { kind: "event_snapshot"; event_seq: number };

export function throughEventSeqOf(
	boundary: FactViewBoundary,
): number | undefined {
	return boundary.kind === "event_snapshot" ? boundary.event_seq : undefined;
}

export function assertFactViewBoundary(
	boundary: FactViewBoundary,
): FactViewBoundary {
	if (
		boundary.kind === "event_snapshot" &&
		(!Number.isSafeInteger(boundary.event_seq) || boundary.event_seq < 0)
	) {
		throw new Error("fact_view_boundary_invalid");
	}
	return boundary;
}
