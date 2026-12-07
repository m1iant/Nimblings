import type {
	GraphExecutionProfile,
	GraphDefinition,
	GraphSnapshotDocument,
} from "../../../graph";

const TEST_EXECUTION_PROFILE: GraphExecutionProfile = {
	rerun: "safe",
	recovery: "resume",
	reason: "Normalized test fixture",
};

/**
 * Builds the one legal persisted Snapshot shape for production-chain tests.
 * The caller supplies the complete executable GraphPayload; this helper only
 * centralizes explicit, non-product fixture metadata.
 */
export function graphSnapshotDocument(
	graph: GraphDefinition,
	options: {
		name?: string;
		execution_profile?: GraphExecutionProfile;
	} = {},
): GraphSnapshotDocument {
	return {
		name: options.name ?? "Normalized test Graph",
		execution_profile:
			options.execution_profile ?? { ...TEST_EXECUTION_PROFILE },
		graph,
	};
}

/** Narrow cast at the boundary from legacy structural fixture builders. */
export function graphPayloadFixture(value: unknown): GraphDefinition {
	return value as GraphDefinition;
}
