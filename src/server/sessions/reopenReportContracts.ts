import type { SessionReopenReport, SessionReopenReports } from "../../storage";

/** Items include current.resolved_by.handed_back from durable successful steps,
 * including informational items. requested_by is the original action payload;
 * an actor_id identifies runtime authority, not a human user. */
export type SessionReopenReportsDTO = Omit<SessionReopenReports, "reports"> & {
	status: "ok";
	reports: (SessionReopenReport & { copy_text: string })[];
};
export type SessionReopenReportsRouteResponse = {
	http_status: number;
	body: SessionReopenReportsDTO | { status: "not_found"; session_id: string };
};
