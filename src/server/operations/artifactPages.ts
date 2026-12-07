import {
	ArtifactFactError,
	isNormalizedArtifactId,
	readArtifactDetailFactsSync,
	readArtifactPublicPreviewSync,
} from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { readRouteHttpStatus } from "../readModel/readRouteResponse";
import { artifactContentPath } from "../readModel/contentUrls";
import { detailViewBoundary, isValidSnapshotEventSeq } from "../readModel/detailViewBoundary";
import type {
	ArtifactDetailReadDTO,
	ArtifactDetailRouteParams,
	ArtifactDetailRouteResponse,
} from "./artifactRouteContracts";

export function readArtifactDetail(
	context: AppServerContext,
	artifactId: string,
	input: { snapshotEventSeq?: number } = {},
): ArtifactDetailReadDTO {
	if (!isNormalizedArtifactId(artifactId)) {
		return invalidArtifactRead(
			context.sessionId,
			artifactId,
			"artifact_identity_invalid",
			"Artifact id is malformed.",
		);
	}
	if (!isValidSnapshotEventSeq(input.snapshotEventSeq)) {
		return invalidArtifactRead(
			context.sessionId,
			artifactId,
			"artifact_snapshot_invalid",
			"Snapshot event sequence must be a nonnegative safe integer.",
		);
	}
	const viewBoundary = detailViewBoundary(input.snapshotEventSeq);
	try {
		return context.db.transaction((tx) => {
			const facts = readArtifactDetailFactsSync(tx, artifactId, {
				view_boundary: viewBoundary,
			});
			if (!facts) {
				return {
					status: "not_found",
					session_id: context.sessionId,
					artifact_id: artifactId,
				};
			}
			const preview = readArtifactPublicPreviewSync(
				tx,
				artifactId,
				viewBoundary,
			);
			if (!preview) {
				throw new ArtifactFactError(
					"artifact_publication_invalid",
					`Artifact ${artifactId} disappeared during materialization.`,
				);
			}
			const targetRef = {
				kind: "artifact" as const,
				session_id: context.sessionId,
				artifact_id: artifactId,
				...(viewBoundary.kind === "event_snapshot"
					? { snapshot_event_seq: viewBoundary.event_seq }
					: {}),
			};
			const relatedRefs = facts.links.items.flatMap((link) =>
				link.owner.kind === "operation"
					? [
							{
								kind: "operation" as const,
								session_id: context.sessionId,
								operation_id: link.owner.operation_id,
								...(viewBoundary.kind === "event_snapshot"
									? { snapshot_event_seq: viewBoundary.event_seq }
									: {}),
							},
						]
					: [],
			);
			return {
				status: "ok",
				kind: "artifact",
				session_id: context.sessionId,
				artifact_id: artifactId,
				artifact_kind: facts.metadata.artifact_kind,
				mime: facts.metadata.mime,
				size_bytes: facts.metadata.size_bytes,
				created_at: facts.metadata.created_at,
				publication_event_seq: facts.metadata.publication_event_seq,
				view_boundary: viewBoundary,
				integrity: preview.integrity,
				preview: preview.content,
				content_url: artifactContentUrl(
					context,
					artifactId,
					input.snapshotEventSeq,
				),
				links: facts.links.items.map((link) => ({
					artifact_link_id: link.artifact_link_id,
					owner: link.owner,
					role: link.role,
					ordinal: link.ordinal,
					owner_publication_event_seq: link.owner_publication_event_seq,
				})),
				links_truncated: facts.links.has_more,
				target_ref: targetRef,
				related_refs: relatedRefs,
			};
		});
	} catch (error) {
		void error;
		return {
			status: "stored_fact_error",
			session_id: context.sessionId,
			artifact_id: artifactId,
			error: {
				code: "artifact_stored_fact_invalid",
				message: "Stored Artifact facts could not be materialized.",
			},
		};
	}
}

export function getArtifactDetailRoute(
	context: AppServerContext,
	params: ArtifactDetailRouteParams,
): ArtifactDetailRouteResponse {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				artifact_id: params.artifactId,
			},
		};
	}
	if (!isNormalizedArtifactId(params.artifactId)) {
		return {
			http_status: 400,
			body: {
				status: "invalid_request",
				session_id: context.sessionId,
				artifact_id: params.artifactId,
				error: {
					code: "artifact_identity_invalid",
					message: "Artifact id is malformed.",
				},
			},
		};
	}
	if (!isValidSnapshotEventSeq(params.snapshotEventSeq)) {
		return {
			http_status: 400,
			body: invalidArtifactRead(
				context.sessionId,
				params.artifactId,
				"artifact_snapshot_invalid",
				"Snapshot event sequence must be a nonnegative safe integer.",
			),
		};
	}
	const body = readArtifactDetail(context, params.artifactId, {
		snapshotEventSeq: params.snapshotEventSeq,
	});
	return {
		http_status: readRouteHttpStatus(body.status),
		body,
	} as ArtifactDetailRouteResponse;
}

export function artifactContentUrl(
	context: AppServerContext,
	artifactId: string,
	snapshotEventSeq?: number,
): string {
	const base = artifactContentPath(context.sessionId, artifactId);
	return snapshotEventSeq === undefined
		? base
		: `${base}?snapshot_event_seq=${snapshotEventSeq}`;
}

function invalidArtifactRead(
	sessionId: string,
	artifactId: string,
	code: "artifact_identity_invalid" | "artifact_snapshot_invalid",
	message: string,
): Extract<ArtifactDetailReadDTO, { status: "invalid_request" }> {
	return {
		status: "invalid_request",
		session_id: sessionId,
		artifact_id: artifactId,
		error: { code, message },
	};
}
