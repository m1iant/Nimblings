import { buildHandBackRequest } from "./batch2ActionRequest";
import { buildReportSendRequest } from "./batch3ActionRequest";
import { resolveReportSendState } from "./batch3ActionResolution";
import type { SessionDbHandle, SessionReopenReport, ReopenReportItem } from "../../../../storage";
import type { WebUIAction } from "../webuiActionSchema";
import type { AppServerRequest } from "./runtime";
import type { LoadedScenarioInput } from "./scenarioInput";
import { resolveScenarioChannelOwner, resolveScenarioChannelTurn, resolveScenarioGraphBinding, resolveScenarioToolInvocation } from "./modelCallChannelResolver";
import { isChannelTurnReference } from "./scenarioAsyncContracts";
import { extendedActionPayloadSchemas } from "./scenarioExtendedContracts";
import { buildContinueFromRequest, buildProcessStopRequest } from "./batch1ActionRequest";

export type ExtendedActionPlan =
 | { kind: "request"; request: AppServerRequest }
 | { kind: "signal"; process_ref: string; signal: NodeJS.Signals; result: Record<string, unknown> };

/** Resolve recorded sources and build the request once, without sending a command. */
export async function buildExtendedAction(input: {
	action: WebUIAction; scenario: LoadedScenarioInput; db: SessionDbHandle;
	read(request: AppServerRequest & { method: "GET" }): Promise<unknown>;
}): Promise<ExtendedActionPlan> {
	const { action, db, scenario } = input;
	const ref = "ref" in action.target ? action.target.ref : undefined;
	const session = encodeURIComponent(db.session.session_id);
	const base = `/sessions/${session}`;
	const captainOwner = resolveScenarioChannelOwner(db, scenario, "captain");
	if (action.kind === "flow.continue_from") {
		if (ref?.type !== "graph_node") throw new Error("Continue requires a named node source.");
		const payload = extendedActionPayloadSchemas[action.kind].parse(action.payload);
		const graph = resolveScenarioGraphBinding(db, scenario, ref.graph_binding_id);
		const runs = db.sqlite.prepare(`SELECT flow.flow_run_id, flow.status, flow.graph_snapshot_id FROM flow_runs flow
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			JOIN events created ON created.subject_kind='flow_run' AND created.subject_id=flow.flow_run_id AND created.event_type='flow_run.created'
			WHERE snapshot.graph_id=? ORDER BY created.event_seq`).all(graph) as { flow_run_id: string; status: string; graph_snapshot_id: string }[];
		const run = runs[payload.run_ordinal - 1];
		if (!run || !["succeeded", "failed", "cancelled", "interrupted"].includes(run.status)) throw new Error("Continue requires the exact ended source Run.");
		const node = db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id=? AND attempt=?").get(run.flow_run_id, ref.name, payload.attempt_ordinal) as { node_run_id: string } | null;
		if (!node) throw new Error("Continue source attempt is unavailable.");
		return { kind: "request", request: buildContinueFromRequest({
			session_id: db.session.session_id, client_command_id: `normalized_${action.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`,
			requested_by: { actor_id: captainOwner.actor_id! },
			conversation_id: captainOwner.conversation_id!, graph_id: graph, flow_run_id: run.flow_run_id, node_run_id: node.node_run_id,
		}) };
	}
	if (!isChannelTurnReference(ref)) throw new Error("Extended control requires an exact channel Turn source.");
	if (action.kind === "process.stop" || action.kind === "process.signal") {
		const payload = extendedActionPayloadSchemas[action.kind].parse(action.payload);
		const tool = resolveScenarioToolInvocation(db, scenario, { channel_id: ref.channel_id, turn_ordinal: ref.turn_ordinal, call_ordinal: payload.call_ordinal, tool_call_id: payload.tool_call_id });
		if (tool.tool_id !== "tool:shell.exec") throw new Error("Process controls require a Shell invocation source.");
		const shell = db.sqlite.prepare("SELECT process_ref FROM shell_processes WHERE origin_tool_invocation_id=?").get(tool.tool_invocation_id) as { process_ref: string } | null;
		if (!shell) throw new Error("Source invocation has no managed Shell process.");
		if (action.kind === "process.stop") return { kind: "request", request: buildProcessStopRequest({
			session_id: db.session.session_id, client_command_id: `normalized_${action.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`,
			requested_by: { actor_id: captainOwner.actor_id! }, tool_invocation_id: tool.tool_invocation_id,
		}) };
		const signal = extendedActionPayloadSchemas["process.signal"].parse(payload).signal;
		return { kind: "signal", process_ref: shell.process_ref, signal, result: { status: "completed", event_kind: "external_event", label: "External event", source: { ...ref, call_ordinal: payload.call_ordinal, tool_call_id: payload.tool_call_id }, signal } };
	}
	const turn = resolveScenarioChannelTurn(db, scenario, ref.channel_id, ref.turn_ordinal);
	const page = await input.read({ method: "GET", path: `${base}/reopen-reports?include_resolved=true` }) as { status: string; reports: SessionReopenReport[] };
	if (page.status !== "ok" || !Array.isArray(page.reports)) throw new Error("Reopen report read failed.");
	if (action.kind === "reopen_report.send_to_captain") {
		const payload = extendedActionPayloadSchemas[action.kind].parse(action.payload);
		if (!captainOwner.conversation_id || !captainOwner.actor_id) throw new Error("Report send requires the resolved Captain owner.");
		const state = await resolveReportSendState({ session_id: db.session.session_id, conversation_id: captainOwner.conversation_id,
			source_turn_id: turn.turn_id, reports: page.reports, pending_captain: payload.pending_captain, read: input.read });
		return { kind: "request", request: buildReportSendRequest({ ...payload, ...state,
			session_id: db.session.session_id, client_command_id: `normalized_${action.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`,
			conversation_id: captainOwner.conversation_id, requested_by: { actor_id: captainOwner.actor_id, conversation_id: captainOwner.conversation_id },
		}) };
	}
	const reports = page.reports.filter(report => report.sections.some(section => section.items.some(item => item.object_ids.turn_id === turn.turn_id || item.initiator.source_ref.turn_id === turn.turn_id)));
	if (reports.length !== 1) throw new Error("Turn source must identify exactly one reopen report; ambiguous history is not selected implicitly.");
	const report = reports[0]!;
	if (action.kind !== "reopen_report.hand_back") throw new Error("Unsupported extended action.");
	const payload = extendedActionPayloadSchemas[action.kind].parse(action.payload);
	const excluded: { report_id: number; kind: string; object_id: string; boundary_ref: ReopenReportItem["boundary_ref"] }[] = [];
	for (const source of payload.excluded_sources ?? []) {
		const tool = resolveScenarioToolInvocation(db, scenario, source);
		const matches = report.sections.flatMap(section => section.items).filter(item => item.initiator.source_ref.tool_invocation_id === tool.tool_invocation_id || item.object_ids.operation_id === tool.tool_invocation_id || item.object_ids.agent_spawn_id === tool.tool_invocation_id);
		if (!matches.length) throw new Error("Deselected source does not belong to this report.");
		for (const item of matches) {
			if (excluded.some(old => old.kind === item.kind && old.object_id === item.object_id && JSON.stringify(old.boundary_ref) === JSON.stringify(item.boundary_ref))) throw new Error("Duplicate deselection source.");
			excluded.push({ report_id: report.report_id, kind: item.kind, object_id: item.object_id, boundary_ref: item.boundary_ref });
		}
	}
	return { kind: "request", request: buildHandBackRequest({ session_id: db.session.session_id, client_command_id: `normalized_${action.action_id.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`, requested_by: { actor_id: captainOwner.actor_id! }, report_ids: [report.report_id], excluded_items: excluded, ...(payload.note !== undefined ? { note: payload.note } : {}) }) };
}
