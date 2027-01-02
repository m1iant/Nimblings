import type {
	TeammateDetailDTO,
	TeammateSummaryDTO,
} from "../settings/teammateRouteContracts";
import type { ModelSelectionDTO } from "../settings/modelSelectionContracts";
import type { WorkspaceSetupSummaryDTO } from "../setup/setupContracts";

export type WorkspaceReadDTO = {
	status: "ok";
	workspace_root?: string;
	/** Opaque per-project namespace for browser session data. */
	workspace_scope?: string;
	initial_draft_session_id?: string;
	captain_model_selection?: ModelSelectionDTO;
	setup?: WorkspaceSetupSummaryDTO;
};

/** Workspace definitions have no fabricated Session participation or Actor. */
export type WorkspaceTeammateDetailDTO = Omit<
	TeammateDetailDTO,
	"participation" | "runtime_actor"
>;
export type WorkspaceTeammateListDTO = {
	status: "ok";
	default_model_selection: ModelSelectionDTO;
	teammates: TeammateSummaryDTO[];
};
export type WorkspaceTeammateReadDTO =
	| { status: "ok"; teammate: WorkspaceTeammateDetailDTO }
	| { status: "not_found"; teammate_id: string };
export type WorkspaceTeammateMutationDTO =
	| { status: "completed"; teammate_id?: string }
	| { status: "failed"; error: { code: string; message: string } };

export type SessionRenameDTO =
	| { status: "ok"; session_id: string; title: string }
	| { status: "not_found"; session_id: string }
	| { status: "invalid_request"; code: string; message: string };
