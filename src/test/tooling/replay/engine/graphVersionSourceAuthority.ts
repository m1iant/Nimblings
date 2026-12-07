import {
	materializeGraphSnapshotSync,
	type SessionDbHandle,
} from "../../../../storage";

/**
 * Compile-honest adapter for Replay's temporarily retained GraphVersion term.
 * The identifier is exactly a stored GraphSnapshot ID; this reader does not
 * invent a Preview, Version-create Event, compiler hash, or captured context.
 * Replay acceptance for the migrated contract belongs to its later owner.
 */
export type AuthenticatedGraphVersionSource = Readonly<{
	graph_version_id: string;
	graph_id: string;
	name: string;
	execution_profile: Readonly<Record<string, unknown>>;
	graph_payload: Readonly<Record<string, unknown>>;
	created_at: string;
}>;

export class GraphVersionSourceAuthorityError extends Error {
	readonly reason: "missing" | "ambiguous" | "invalid";

	constructor(
		reason: "missing" | "ambiguous" | "invalid",
		message: string,
	) {
		super(message);
		this.name = "GraphVersionSourceAuthorityError";
		this.reason = reason;
	}
}

export function readAuthenticatedGraphVersionSource(
	db: SessionDbHandle,
	graphVersionId: string,
): AuthenticatedGraphVersionSource {
	try {
		const snapshot = materializeGraphSnapshotSync(db, graphVersionId);
		return Object.freeze({
			graph_version_id: snapshot.graph_snapshot_id,
			graph_id: snapshot.graph_id,
			name: snapshot.name,
			execution_profile: Object.freeze({ ...snapshot.execution_profile }),
			graph_payload: Object.freeze({ ...snapshot.graph }),
			created_at: snapshot.created_at,
		});
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("graph_snapshot_not_found:")
		) {
			throw new GraphVersionSourceAuthorityError(
				"missing",
				"The selected GraphSnapshot is missing.",
			);
		}
		throw new GraphVersionSourceAuthorityError(
			"invalid",
			"The selected GraphSnapshot document is invalid.",
		);
	}
}
