import type { ReopenHandBackAction } from "../../storage";
import type { ReopenHandBackPlan } from "../../storage";

export type ReopenHandBackRouteResponse = { http_status: number; body:
	| ({ status: "ok"; session_id: string } & ReopenHandBackPlan)
	| { status: "applied" | "already_applied"; action: ReopenHandBackAction }
	| { status: "rejected" | "invalid_request"; code: string; message: string }
	| { status: "command_conflict"; action_id: string }
	| { status: "not_found"; session_id: string }
};
