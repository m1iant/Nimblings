import type { TurnSteerSummaryDTO } from "../conversations/steerRouteContracts";
import type { TurnInterruptSummaryDTO } from "../conversations/interruptRouteContracts";
import type { QueueManagementEffect } from "../../core";
import type { FactViewBoundary, RuntimeRef } from "../../core";
import type {
	CommandEffectFact,
	CommandTargetFact,
	CommandType,
} from "../../storage";
import type { ReadRouteResponse } from "../http/routeSharedContracts";

export type CommandDetailDTO = {
	status: "ok";
	kind: "command";
	session_id: string;
	command_id: string;
	command_type: CommandType;
	command_status: "queued" | "applied" | "cancelled" | "failed";
	queue: { scope: string; sequence: number; position?: number };
	target: CommandTargetFact;
	effect?: CommandEffectFact;
	steer?: TurnSteerSummaryDTO;
	interrupt?: TurnInterruptSummaryDTO;
	management?: { event_seq: number; effect: QueueManagementEffect };
	failure_code?: string;
	created_at: string;
	updated_at: string;
	terminal_at?: string;
	creation_event_seq: number;
	last_event_seq: number;
	view_boundary: FactViewBoundary;
	target_ref: RuntimeRef;
	related_refs: RuntimeRef[];
};

export type CommandDetailReadDTO =
	| CommandDetailDTO
	| { status: "not_found"; session_id: string; command_id: string }
	| {
			status: "invalid_request";
			session_id: string;
			command_id: string;
			error: { code: "command_identity_invalid"; message: string };
	  }
	| {
			status: "stored_fact_error";
			session_id: string;
			command_id: string;
			error: { code: "command_stored_fact_invalid"; message: string };
	  };

export type CommandDetailRouteParams = {
	sessionId: string;
	commandId: string;
	snapshotEventSeq?: number;
};

export type CommandDetailRouteResponse = ReadRouteResponse<
	CommandDetailReadDTO,
	200 | 400 | 404 | 500
>;
