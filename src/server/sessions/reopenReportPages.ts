import { readSessionReopenReportsSync, renderReopenReportText } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { SessionReopenReportsRouteResponse } from "./reopenReportContracts";

/** Session-local read only. Opening or copying the report does not open a notice gate. */
export function getSessionReopenReportsRoute(context: AppServerContext,
	params: { sessionId: string; includeResolved?: boolean }): SessionReopenReportsRouteResponse {
	if (params.sessionId !== context.sessionId) return { http_status: 404, body: { status: "not_found", session_id: params.sessionId } };
	const read = readSessionReopenReportsSync(context.db, { include_resolved: params.includeResolved,
		max_node_runs_per_flow_run: context.maxNodeRunsPerFlowRun });
	return { http_status: 200, body: { status: "ok", ...read,
		reports: read.reports.map(report => ({ ...report, copy_text: renderReopenReportText(report) })) } };
}
