import type { FactViewBoundary, RuntimeRef } from "../../core";
import type { ReadRouteResponse } from "../http/routeSharedContracts";

export type ArtifactOwnerDTO =
	| { kind: "operation"; operation_id: string }
	| { kind: "conversation_item"; conversation_item_id: string }
	| { kind: "node_result"; node_result_id: string };

export type ArtifactLinkDTO = {
	artifact_link_id: number;
	owner: ArtifactOwnerDTO;
	role: string;
	ordinal: number;
	owner_publication_event_seq: number;
};

export type ArtifactDetailDTO = {
	status: "ok";
	kind: "artifact";
	session_id: string;
	artifact_id: string;
	artifact_kind: string;
	mime: string;
	size_bytes: number;
	created_at: string;
	publication_event_seq: number;
	view_boundary: FactViewBoundary;
	integrity: "verified" | "partial";
	preview:
		| {
				kind: "text";
				text: string;
				omitted: false;
				truncated: boolean;
				source_bytes_read: number;
		  }
		| {
				kind: "omitted";
				reason: "binary_content";
				omitted: true;
				truncated: false;
		  };
	content_url: string;
	links: ArtifactLinkDTO[];
	links_truncated: boolean;
	target_ref: RuntimeRef;
	related_refs: RuntimeRef[];
};

export type ArtifactDetailReadDTO =
	| ArtifactDetailDTO
	| {
			status: "not_found";
			session_id: string;
			artifact_id: string;
	  }
	| {
			status: "invalid_request";
			session_id: string;
			artifact_id: string;
			error: {
				code: "artifact_identity_invalid" | "artifact_snapshot_invalid";
				message: string;
			};
	  }
	| {
			status: "stored_fact_error";
			session_id: string;
			artifact_id: string;
			error: {
				code: "artifact_stored_fact_invalid";
				message: string;
			};
	  };

export type ArtifactDetailRouteParams = {
	sessionId: string;
	artifactId: string;
	snapshotEventSeq?: number;
};

export type ArtifactDetailRouteResponse = ReadRouteResponse<
	ArtifactDetailReadDTO,
	200 | 400 | 404 | 500
>;
