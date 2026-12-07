import type { JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import { readContinuationRestoredFromSync, readFlowRunContinuationSourceSync } from "../flowRuns/flowContinuationSource";
import { createStorageIntrospectionReadFacade } from "./introspectionReadFacade";
import { readOperationDetailSnapshotSync } from "../operations/operationSnapshotReader";
import { readGraphVersionAtEventSeqSync } from "./graphVersions";
import {
	listIntrospectionFlowRunVariablesSync,
	listIntrospectionGuardChecksSync,
	listIntrospectionGuardPolicyDecisionsSync,
	listIntrospectionInputRequestsSync,
	listIntrospectionNodeResultsSync,
	listIntrospectionNodeRunsSync,
	listIntrospectionOutputNodeEmissionsSync,
	readIntrospectionFlowRunSync,
	type IntrospectionFlowListReadInput,
} from "./introspectionFlowListReadPlans";
import { asObject, json, readContent } from "../../introspection";
import {
	candidateLimit,
	buildIntrospectionList,
	buildIntrospectionPage,
	pick,
	duration,
	summaryValue,
} from "./introspectionSummary";
import { querySummary } from "./introspectionQuerySummary";
import type { IntrospectionRequest } from "../../introspection";
import {
	notFound,
	readIntrospectionEvents,
	introspectionReadDefaults,
	syncRead,
} from "./introspectionQuery";
import { fieldValue } from "../../graph";

export function readIntrospectionFlowRun(
	tx: StorageReader,
	snapshot: number,
	request: IntrospectionRequest,
): JsonValue {
	const flowRunId = String(request.flow_run_id);
	const flowRun =
		readIntrospectionFlowRunSync(tx, flowRunId, snapshot) ?? notFound("FlowRun");
	const input: IntrospectionFlowListReadInput = {
		filter: { ...request.filter, flow_run_id: flowRunId },
		limit: candidateLimit(request) + 1,
		through_event_seq: snapshot,
		include_content: "preview",
	};
	const version =
		readGraphVersionAtEventSeqSync(tx, flowRun.graph_version_id, snapshot) ??
		notFound("Executed Graph revision");
	const nodes = asObject(version.graph_payload_json).nodes;
	const definitions = new Map(
		(Array.isArray(nodes) ? nodes : [])
			.map(asObject)
			.map((node) => [String(node.graph_node_id), node]),
	);
	const describe = (value: unknown): Record<string, JsonValue> => {
		const row = asObject(json(value));
		const node = definitions.get(String(row.graph_node_id));
		return asObject(
			json({
				...pick(row, [
					"node_run_id",
					"graph_node_id",
					"attempt",
					"status",
					"conversation_id",
					"turn_id",
					"created_at",
					"started_at",
					"terminal_at",
					"result_node_result_id",
					"node_result_id",
					"value_kind",
					"guard_check_id",
					"guard_id",
					"outcome",
					"policy_decision_id",
					"policy_id",
					"reason_code",
					"input_request_id",
					"answered_at",
					"output_emission_id",
					"source_node_result_id",
					"variable_name",
					"is_set",
				]),
				...(node
					? {
							name: node.label ?? row.graph_node_id,
							node_type: node.kind,
							description: node.description,
						}
					: {}),
				...duration(row),
			}),
		);
	};
	const run = tx.sqlite
		.prepare(`SELECT COUNT(*) AS ordinal FROM events created JOIN flow_runs flow ON flow.flow_run_id=created.subject_id JOIN graph_snapshots version ON version.graph_snapshot_id=flow.graph_snapshot_id
		WHERE created.subject_kind='flow_run' AND created.event_type='flow_run.created' AND version.graph_id=? AND created.event_seq<=(SELECT event_seq FROM events WHERE subject_kind='flow_run' AND subject_id=? AND event_type='flow_run.created')`)
		.get(flowRun.graph_id, flowRunId) as { ordinal: number };
	// A continued Run keeps the parent's attempts that succeeded before this
	// point; they are read on the parent Run, not repeated here.
	const continuation = readFlowRunContinuationSourceSync(tx, flowRunId);
	const base = {
		flow_run_id: flowRunId,
		graph_id: flowRun.graph_id,
		graph_version_id: flowRun.graph_version_id,
		name: version.name,
		revision: version.revision_ordinal,
		run_number: run.ordinal,
		...(continuation
			? {
					continued_from: {
						flow_run_id: continuation.parent_flow_run_id,
						node_run_id: continuation.node_run_id,
						graph_node_id: continuation.graph_node_id,
						attempt: continuation.attempt,
						kept: "attempts of that Run that succeeded before this attempt became ready",
						...(readContinuationRestoredFromSync(tx, flowRunId) ? { variables_restored_from: readContinuationRestoredFromSync(tx, flowRunId)! } : {}),
					},
				}
			: {}),
	};
	if (request.view === "summary") {
		const currentNodes = [
			"ready",
			"running",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
		].flatMap((status) =>
			listIntrospectionNodeRunsSync(tx, {
				...input,
				filter: { flow_run_id: flowRunId, status },
			}),
		);
		const failedNodes = listIntrospectionNodeRunsSync(tx, {
			...input,
			filter: { flow_run_id: flowRunId, status: "failed" },
		});
		return json({
			...base,
			status: flowRun.status,
			started_at: flowRun.started_at,
			terminal_at: flowRun.terminal_at,
			...duration(asObject(json(flowRun))),
			current_nodes: buildIntrospectionList(
				currentNodes.map((node) => ({
					...describe(node),
					...(node.status.startsWith("waiting_")
						? { waiting_for: node.status.slice("waiting_".length) }
						: {}),
				})),
				request,
			),
			failed_nodes: buildIntrospectionList(
				failedNodes.map((node) => ({
					...describe(node),
					...(node.error_json !== undefined
						? { error: summaryValue(node.error_json, request) }
						: {}),
				})),
				request,
			),
			outputs: buildIntrospectionList(
				listIntrospectionOutputNodeEmissionsSync(tx, input).map((row) => ({
					...describe(row),
					value: summaryValue(row.output_text, request),
				})),
				request,
			),
		});
	}
	if (request.view === "events")
		return {
			...base,
			...asObject(
				readIntrospectionEvents(
					tx,
					snapshot,
					{
						...request.filter,
						flow_run_id: flowRunId,
					},
					request,
				),
			),
		};
	if (request.view === "nodes") {
		const rows = listIntrospectionNodeRunsSync(tx, input);
		return {
			...base,
			...asObject(
				buildIntrospectionList(
					rows.map((row) => {
						const result = row.result_node_result_id ? listIntrospectionNodeResultsSync(tx, { ...input, limit: 1, filter: { flow_run_id: flowRunId, node_result_id: row.result_node_result_id } })[0] : undefined;
						return {
							...describe(row),
							...(row.error_json !== undefined ? { error: summaryValue(row.error_json, request) } : {}),
							...(result ? { result: summaryValue(result.json_body !== undefined ? result.json_body : result.text_body ?? result.result_text, request) } : {}),
						};
					}),
					request,
				),
			),
		};
	}
	if (request.view === "typescript") {
		if (!request.execution_id) {
			const reader = createStorageIntrospectionReadFacade(tx, {
				snapshotEventSeq: snapshot,
		matchOperationsBeforeLimit: true,
			});
			return {
				...base,
				...asObject(
					buildIntrospectionPage(
						syncRead(
							reader.listTypeScriptExecutions!({
								...introspectionReadDefaults,
								limit: candidateLimit(request) + 1,
								filter: input.filter,
							}),
						),
						request,
						(row) => querySummary(tx, snapshot, "typescript", row, request),
					),
				),
			};
		}
		const reader = createStorageIntrospectionReadFacade(tx, {
			snapshotEventSeq: snapshot,
		matchOperationsBeforeLimit: true,
		});
		const membership = syncRead(
			reader.listTypeScriptExecutions!({
				...introspectionReadDefaults,
				filter: {
					...input.filter,
					typescript_execution_id: String(request.execution_id),
				},
			}),
		);
		const members = Array.isArray(membership)
			? membership
			: (membership as { items: readonly JsonValue[] }).items;
		if (!members.length)
			notFound("TypeScript execution with the requested filters");
		if (!request.field)
			return {
				...base,
				...querySummary(
					tx,
					snapshot,
					"typescript",
					asObject(members[0]),
					request,
				),
				fields: ["input", "result", "diagnostics", "code"],
			};
		const ts =
			readOperationDetailSnapshotSync(
				tx,
				String(request.execution_id),
				snapshot,
			)?.typeScriptExecution ?? notFound("TypeScript execution");
		if (
			ts.flow_run_id !== flowRunId ||
			(request.filter?.node_run_id &&
				request.filter.node_run_id !== ts.node_run_id) ||
			(request.filter?.graph_node_id &&
				request.filter.graph_node_id !== ts.graph_node_id)
		)
			notFound("TypeScript execution in this FlowRun");
		let value: JsonValue | undefined;
		if (request.field === "code")
			value = fieldValue(
				executedNode(tx, snapshot, ts.graph_snapshot_id, ts.graph_node_id),
				"code",
			);
		else
			value =
				request.field === "input"
					? ts.input_json
					: request.field === "result"
						? ts.result_json
						: ts.diagnostics_json;
		return {
			...base,
			...pick(
				querySummary(tx, snapshot, "typescript", asObject(json(ts)), request),
				[
					"typescript_execution_id",
					"operation_status",
					"outcome",
					"node_run_id",
					"graph_node_id",
					"attempt",
					"name",
					"created_at",
					"terminal_at",
					"duration_ms",
				],
			),
			...(request.field
				? {
						field: request.field,
						content: readContent(value, request.read),
						...(request.field === "input"
							? {
									scope:
										"Only the recorded input is available; unrecorded historical variable values cannot be reconstructed.",
								}
							: {}),
					}
				: {
						fields: {
							input: summaryValue(ts.input_json, request),
							result: summaryValue(ts.result_json, request),
							diagnostics: summaryValue(ts.diagnostics_json, request),
							code: {
								graph_version_id: ts.graph_snapshot_id,
								graph_node_id: ts.graph_node_id,
							},
						},
					}),
		};
	}
	let rows: Record<string, JsonValue>[] = [];
	if (request.view === "variables") {
		input.filter.variable_names = request.names as string[] | undefined;
		rows = listIntrospectionFlowRunVariablesSync(tx, input).map((row) => ({
			...describe(row),
			type:
				(
					asObject(asObject(version.graph_payload_json).contract).variables as
						| JsonValue[]
						| undefined
				)
					?.map(asObject)
					.find((entry) => entry.name === row.variable_name)?.type ?? null,
			value: !row.is_set
				? {
						available: false,
						availability: "unset",
						reason: "This variable has not been set.",
					}
				: request.field
					? readContent(row.value_json, request.read)
					: summaryValue(row.value_json, request),
		}));
		if (request.names && rows.length !== (request.names as string[]).length)
			notFound("Flow variable");
	} else if (request.view === "results") {
		input.filter.node_result_id = request.result_id as string | undefined;
		rows = listIntrospectionNodeResultsSync(tx, input).map((row) => ({
			...describe(row),
			value: request.field
				? readContent(
						row.json_body !== undefined
							? row.json_body
							: (row.text_body ?? row.result_text),
						request.read,
					)
				: summaryValue(
						row.json_body !== undefined
							? row.json_body
							: (row.text_body ?? row.result_text),
						request,
					),
		}));
	} else if (request.view === "outputs") {
		input.filter.output_emission_id = request.output_id as string | undefined;
		rows = listIntrospectionOutputNodeEmissionsSync(tx, input).map((row) => {
			const source = listIntrospectionNodeResultsSync(tx, {
				...input,
				filter: {
					flow_run_id: flowRunId,
					node_result_id: row.source_node_result_id,
				},
				limit: 1,
			})[0];
			const value =
				source?.json_body !== undefined
					? source.json_body
					: (source?.text_body ?? row.output_text);
			return {
				...describe(row),
				value: request.field
					? readContent(value, request.read)
					: summaryValue(value, request),
				source: source ? describe(source) : null,
			};
		});
	} else if (request.view === "guards") {
		input.filter.guard_check_id = request.check_id as string | undefined;
		input.filter.guard_id = request.phase
			? `${request.phase}_guard`
			: undefined;
		rows = listIntrospectionGuardChecksSync(tx, input).map((row) => {
			const node = executedNode(
				tx,
				snapshot,
				row.graph_version_id,
				row.graph_node_id,
			);
			const value =
				request.field === "definition" ? node?.[row.guard_id] : row.result_json;
			return {
				...describe(row),
				phase: row.guard_id === "input_guard" ? "input" : "output",
				purpose:
					asObject(node[row.guard_id]).description ??
					asObject(node[row.guard_id]).name ??
					row.guard_id.replace("_", " "),
				...(request.field
					? { content: readContent(value, request.read) }
					: { result: summaryValue(row.result_json, request) }),
			};
		});
	} else if (request.view === "policies") {
		input.filter.policy_decision_id = request.decision_id as string | undefined;
		rows = listIntrospectionGuardPolicyDecisionsSync(tx, input).map((row) => ({
			...describe(row),
			...(request.field
				? { content: readContent(row.detail_json, request.read) }
				: {
						detail: summaryValue(row.detail_json, request),
						reason: row.reason_code.replaceAll("_", " "),
					}),
		}));
	} else if (request.view === "inputs") {
		input.filter.input_request_id = request.request_id as string | undefined;
		rows = listIntrospectionInputRequestsSync(tx, input).map((row) => {
			// InputRequest operation identity is the tool invocation which created it.
			const detail = readOperationDetailSnapshotSync(
				tx,
				row.input_request_id,
				snapshot,
			)?.inputRequest;
			return {
				...describe(row),
				...(request.field
					? {
							field: request.field,
							content:
								request.field === "answer" && row.status !== "answered"
									? {
											available: false,
											availability: row.status,
											reason:
												row.status === "pending"
													? "Awaiting an answer."
													: "This request was cancelled.",
										}
									: readContent(
											request.field === "question"
												? detail?.question
												: detail?.answer,
											request.read,
										),
						}
					: {
							question: summaryValue(detail?.question, request),
							...(detail?.answer !== undefined
								? { answer: summaryValue(detail.answer, request) }
								: {}),
						}),
			};
		});
	}
	if (
		[
			request.result_id,
			request.output_id,
			request.check_id,
			request.decision_id,
			request.request_id,
		].some(Boolean) &&
		!rows.length
	)
		notFound("Requested runtime object");
	return { ...base, ...asObject(buildIntrospectionList(rows, request)) };
}
function executedNode(
	tx: StorageReader,
	snapshot: number,
	versionId: string,
	nodeId: string,
): Record<string, JsonValue> {
	const graph =
		readGraphVersionAtEventSeqSync(tx, versionId, snapshot) ??
		notFound("Executed Graph revision");
	const nodes = asObject(graph.graph_payload_json).nodes;
	const node = Array.isArray(nodes)
		? nodes.map(asObject).find((node) => node.graph_node_id === nodeId)
		: undefined;
	return node ?? notFound("Executed node definition");
}
