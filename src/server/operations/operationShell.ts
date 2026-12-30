import { readBackgroundAgent } from "../sessions/sessionBackgroundAgents";
import { idSchema } from "../../core";
import { readFlowRunOperationSummaries } from "../graphs/flowRunOperationSummary";
import { type TypeScriptNodeConfig } from "../../graph";
import {
	OperationDetailFactError,
	readActor,
	readGraphSnapshotPayload,
	readOperationDetailFacts,
	readOperationDetailSnapshot,
	shellProcessByToolOperationSync,
	type OperationDetailFacts,
} from "../../storage";
import { readActorModelSelection, readConversationModelSelection } from "../settings/modelSelection";
import { type AppServerContext } from "../bootstrap/contextTypes";
import {
	inputOperationDetailDTO,
	isActiveShellOperationStatus,
	modelCallOperationDetailDTO,
	operationDetailReadModelHint,
	operationDetailOkDTO,
	operationRowToDTO,
	shellOutputStreamId,
	shellProcessDetailDTO,
	typeScriptOperationDetailDTO,
	type OperationDetailSource,
} from "../readModel/detailDtos";
import { operationPathSummaryDTO } from "../readModel/pathSummaryDtos";
import {
	type OperationDetailReadDTO,
	type OperationDTO,
	type OperationDetailRouteParams,
	type OperationDetailRouteResponse,
	type ShellLiveOutputSnapshotReadDTO,
	type ShellLiveOutputSnapshotRouteParams,
	type ShellLiveOutputSnapshotRouteResponse,
} from "./operationRouteContracts";
import { operationLaunchedByDTO, operationParametersDTO } from "./operationLaunchedBy";
import { SHELL_EXEC_TOOL_ID, shellProcessRefForToolInvocation } from "../../tools";
import { selectToolInvocationDetailRegistration } from "./toolInvocationDetailRegistry";
import {
	agentOperationDetailDTO,
	fileChangeOperationDetailDTO,
	fileReadOperationDetailDTO,
	searchOperationDetailDTO,
	shellOperationDetailDTO,
	shellProcessOperationDetailDTO,
	toolOperationDetailDTO,
} from "./toolOperationDetailDtos";
import { materializeUserVisibleToolText } from "./toolDetailMaterialization";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import {
	isAbsolute,
	relative,
	resolve,
	sep,
} from "node:path";


/** Reconstruct a complete historic File Read only while its current source still matches. */
export async function readCurrentFileReadPage(input: {
	projectRoot: string;
	relativePath?: string;
	expectedHash?: string;
	offset: number;
	/** The bytes the recorded read returned; the page covers only that slice of the current file. */
	range?: { start_byte?: number; end_byte?: number };
}) {
	const unavailable = { status: "unavailable" as const, reason: "The original file is no longer available in this Workspace." };
	if (!input.relativePath || isAbsolute(input.relativePath) || !input.expectedHash) return unavailable;
	try {
		const root = await realpath(input.projectRoot);
		const target = await realpath(resolve(root, input.relativePath));
		const within = relative(root, target);
		if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) return unavailable;
		const bytes = await readFile(target);
		if (createHash("sha256").update(bytes).digest("hex") !== input.expectedHash)
			return { status: "changed" as const, reason: "The current file differs from the recorded read. Its original full content cannot be reconstructed from the preview." };
		const sliceStart = input.range && Number.isSafeInteger(input.range.start_byte) && (input.range.start_byte as number) >= 0 ? Math.min(input.range.start_byte as number, bytes.length) : 0;
		const sliceEnd = input.range && Number.isSafeInteger(input.range.end_byte) && (input.range.end_byte as number) >= sliceStart ? Math.min(input.range.end_byte as number, bytes.length) : bytes.length;
		let content: string;
		try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(sliceStart, sliceEnd)); }
		catch { return { status: "unavailable" as const, reason: "The recorded range of the file is not valid UTF-8 text." }; }
		let end = Math.min(content.length, input.offset + 64_000);
		if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1] ?? "")) end -= 1;
		return { status: "unchanged" as const, text: content.slice(input.offset, end), ...(end < content.length ? { next_offset: end } : {}) };
	} catch { return unavailable; }
}


export {
	stopShellProcessCommand,
	confirmShellProcessEndedCommand,
	postShellProcessConfirmEndedRoute,
	publishShellProcessUpdated,
	postShellProcessStopRoute,
	cleanupSessionShellProcesses,
	observeManagedShellProcessNaturalExits,
	observeManagedShellProcessLostProcesses,
} from "./shellProcessActions";

export async function readOperationDetail(
	context: AppServerContext,
	operationId: string,
): Promise<OperationDetailReadDTO> {
	let facts: Awaited<ReturnType<typeof readOperationDetailFacts>>;
	try {
		facts = await readOperationDetailFacts(context.db, operationId);
		return await materializeOperationDetail(context, operationId, facts);
	} catch (error) {
		if (!(error instanceof OperationDetailFactError)) throw error;
		return storedOperationDetailError(context, operationId);
	}
}

/**
 * Reads the same public Operation detail through an inclusive immutable Event
 * boundary.
 */
export async function readOperationDetailAtEventSeq(
	context: AppServerContext,
	operationId: string,
	eventSeq: number,
): Promise<OperationDetailReadDTO> {
	let facts: Awaited<ReturnType<typeof readOperationDetailSnapshot>>;
	try {
		facts = await readOperationDetailSnapshot(
			context.db,
			operationId,
			eventSeq,
		);
		return await materializeOperationDetail(context, operationId, facts);
	} catch (error) {
		if (!(error instanceof OperationDetailFactError)) throw error;
		if (error.code === "operation_snapshot_out_of_range") {
			return {
				status: "invalid_request",
				session_id: context.sessionId,
				operation_id: operationId,
				error: {
					code: "operation_identity_invalid",
					message: "Operation id or Event boundary is malformed.",
				},
			};
		}
		return storedOperationDetailError(context, operationId);
	}
}

async function materializeOperationDetail(
	context: AppServerContext,
	operationId: string,
	facts: Awaited<ReturnType<typeof readOperationDetailFacts>>,
): Promise<OperationDetailReadDTO> {
	const detail = await materializeOperationDetailBody(context, operationId, facts);
	if (detail.status !== "ok" || !facts) return detail;
	// This historical shape has no question to supplement. Keep the pre-creation
	// read at its existing boundary, without fetching current launch metadata.
	if (detail.view.kind === "input" && detail.view.request_state === "not_created") return detail;
	if (detail.view.kind === "agent" && detail.view_boundary.kind === "current_latest") {
		detail.view.background = await readBackgroundAgent(context, operationId);
	}
	if (detail.view.kind === "agent" && detail.view.spawn_state === "created") {
		const childSelection = detail.view.child_conversation_id
			? await readConversationModelSelection(context, detail.view.child_conversation_id)
			: undefined;
		if (childSelection) {
			detail.view.child_model_selection = childSelection;
		} else if (detail.view.child_actor_id) {
			const childActor = await readActor(context.db, detail.view.child_actor_id);
			if (childActor) {
				detail.view.child_model_selection = await readActorModelSelection(context, childActor);
			}
		}
	}
	const launchedBy = await operationLaunchedByDTO(context, operationId, facts.operation.operation_kind);
	const toolInvocation = facts.toolInvocation;
	const parameters = toolInvocation
		? await operationParametersDTO(context, toolInvocation.tool_id, toolInvocation.input_json, {
				hasDiff: detail.view.kind === "file_change" && Boolean(detail.view.diff_preview?.text),
			})
		: undefined;
	return {
		...detail,
		...(launchedBy ? { launched_by: launchedBy } : {}),
		...(parameters ? { parameters } : {}),
	};
}

type OperationDetailRegistration = {
	matches: (row: OperationDetailSource, facts: OperationDetailFacts) => boolean;
	readTypeScriptConfig?: (context: AppServerContext, facts: OperationDetailFacts) => Promise<TypeScriptNodeConfig | undefined>;
	build: (context: AppServerContext, row: OperationDetailSource, operation: OperationDTO, facts: OperationDetailFacts, config?: TypeScriptNodeConfig) => OperationDetailReadDTO;
};

const OPERATION_DETAIL_REGISTRATIONS: readonly OperationDetailRegistration[] = [
	{
		matches: row => row.operation_kind === "model",
		build: (context, row, operation, facts) => {
			if (!facts.modelCall) {
				throw new OperationDetailFactError(
					"operation_subtype_invalid",
					"Normalized ModelCall detail is unavailable.",
				);
			}
			return modelCallOperationDetailDTO(
				context,
				row,
				operation,
				facts.modelCall,
				{
					responseJson: facts.modelResponse,
				},
			);
		},
	},
	{
		matches: row => row.operation_kind === "typescript",
		readTypeScriptConfig: (context, facts) => {
			if (!facts.typeScriptExecution) {
				throw new OperationDetailFactError(
					"operation_subtype_invalid",
					"Normalized TypeScriptExecution detail is unavailable.",
				);
			}
			return typeScriptExecutionConfig(context, facts.typeScriptExecution);
		},
		build: (context, row, operation, facts, config) => {
			return typeScriptOperationDetailDTO(
				context,
				row,
				operation,
				facts.typeScriptExecution!,
				config,
			);
		},
	},
	{
		matches: row => row.operation_kind === "shell",
		build: (context, row, operation, facts) => {
			if (!facts.shellProcess) {
				throw new OperationDetailFactError(
					"operation_subtype_invalid",
					"Normalized ShellProcess detail is unavailable.",
				);
			}
			return shellProcessOperationDetailDTO(
				context,
				row,
				operation,
				facts.shellProcess,
			);
		},
	},
	{
		matches: (ignoredRow, facts) => Boolean(facts.inputRequest),
		build: (context, row, operation, facts) => inputOperationDetailDTO(context, row, operation, facts.inputRequest!),
	},
	{
		matches: (row, facts) => row.operation_kind === "tool" && facts.toolInvocation?.tool_id === "tool:user.input_request",
		build: (context, row, operation, facts) => {
			// The writer records starting, then running, then input_request.created.
			// For historical running, storage already rejects a missing child when
			// created is visible. Starting necessarily precedes that creation.
			if (facts.view_boundary.kind === "event_snapshot" &&
				(row.operation_status === "starting" || row.operation_status === "running")) {
				return operationDetailOkDTO(context, row, operation, {
					detailKind: "input", contentRefs: [], evidenceRefs: [],
					view: { kind: "input", request_state: "not_created", status: row.operation_status },
				});
			}
			// Storage rejects a missing required InputRequest before dispatch. A
			// tool refused before asking has no child and uses the ordinary DTO.
			return toolOperationDetailDTO(context, row, operation, facts.toolInvocation!);
		},
	},
	{
		matches: (ignoredRow, facts) => !facts.toolInvocation,
		build: () => {
			throw new OperationDetailFactError(
				"operation_subtype_invalid",
				"Normalized ToolInvocation detail is unavailable.",
			);
		},
	},
];

async function materializeOperationDetailBody(
	context: AppServerContext,
	operationId: string,
	facts: Awaited<ReturnType<typeof readOperationDetailFacts>>,
): Promise<OperationDetailReadDTO> {
	if (!facts) {
		return {
			status: "not_found",
			session_id: context.sessionId,
			operation_id: operationId,
		};
	}
	const row = operationDetailSource(facts);
	const operation = operationRowToDTO(context, row, {
		toolId: facts.toolInvocation?.tool_id,
		viewBoundary: facts.view_boundary,
	});
	if (facts.view_boundary.kind === "current_latest" && facts.toolInvocation?.tool_id === "tool:graph.run") {
		operation.graph_run = readFlowRunOperationSummaries(context.db, [operationId]).get(operationId);
	}
	const registration = OPERATION_DETAIL_REGISTRATIONS.find(entry => entry.matches(row, facts));
	if (registration) {
		const config = registration.readTypeScriptConfig
			? await registration.readTypeScriptConfig(context, facts)
			: undefined;
		return registration.build(context, row, operation, facts, config);
	}
	const toolInvocation = facts.toolInvocation!;
	const toolRegistration = selectToolInvocationDetailRegistration(toolInvocation);
	return toolRegistration.build({
		shell: () => shellOperationDetailDTO(context, row, operation, toolInvocation, facts.shellProcess ?? null),
		search: () => searchOperationDetailDTO(context, row, operation, toolInvocation),
		file_read: () => fileReadOperationDetailDTO(context, row, operation, toolInvocation),
		file_change: () => fileChangeOperationDetailDTO(context, row, operation, toolInvocation),
		agent: () => agentOperationDetailDTO(context, row, operation, toolInvocation, facts.agentSpawn ?? null),
		skill: () => toolOperationDetailDTO(context, row, operation, toolInvocation),
		tool: () => toolOperationDetailDTO(context, row, operation, toolInvocation),
	});
}

function storedOperationDetailError(
	context: AppServerContext,
	operationId: string,
): OperationDetailReadDTO {
	return {
		status: "stored_fact_error",
		session_id: context.sessionId,
		operation_id: operationId,
		error: {
			code: "operation_stored_fact_invalid",
			message: "Stored operation facts could not be materialized.",
		},
	};
}

async function typeScriptExecutionConfig(
	context: AppServerContext,
	execution: {
		graph_snapshot_id: string;
		graph_node_id: string;
	},
): Promise<TypeScriptNodeConfig | undefined> {
	const graphPayload = await readGraphSnapshotPayload(
		context.db,
		execution.graph_snapshot_id,
	);
	if (!graphPayload) return undefined;
	const node = graphPayload.nodes.find(
		(candidate) => candidate.graph_node_id === execution.graph_node_id,
	);
	return node?.kind === "TypeScriptNode" || node?.kind === "DecisionNode"
		? node.config
		: undefined;
}

export async function getOperationDetailRoute(
	context: AppServerContext,
	params: OperationDetailRouteParams,
): Promise<OperationDetailRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				operation_id: params.operationId,
			},
		};
	}
	if (
		params.operationId.length > 256 ||
		!idSchema.safeParse(params.operationId).success ||
		(params.snapshotEventSeq !== undefined &&
			(!Number.isSafeInteger(params.snapshotEventSeq) ||
				params.snapshotEventSeq < 0)) ||
		(params.currentFileOffset !== undefined && (!Number.isSafeInteger(params.currentFileOffset) || params.currentFileOffset < 0 || params.snapshotEventSeq !== undefined))
	) {
		return {
			http_status: 400,
			body: {
				status: "invalid_request",
				session_id: context.sessionId,
				operation_id: params.operationId,
				error: {
					code: "operation_identity_invalid",
					message: "Operation id or Event boundary is malformed.",
				},
			},
		};
	}

	const body =
		params.snapshotEventSeq === undefined
			? await readOperationDetail(context, params.operationId)
			: await readOperationDetailAtEventSeq(
					context,
					params.operationId,
					params.snapshotEventSeq,
				);
	if (body.status === "ok" && body.view.kind === "file_read" && params.currentFileOffset !== undefined) {
		body.view.current_file = await readCurrentFileReadPage({ projectRoot: context.db.session.project_root, relativePath: body.view.target_path?.relative_path, expectedHash: body.view.sha256, offset: params.currentFileOffset, range: body.view.range });
	}
	if (body.status === "not_found") return { http_status: 404, body };
	if (body.status === "invalid_request") return { http_status: 400, body };
	if (body.status === "stored_fact_error") return { http_status: 500, body };
	return { http_status: 200, body };
}

function operationDetailSource(
	facts: NonNullable<Awaited<ReturnType<typeof readOperationDetailFacts>>>,
): OperationDetailSource {
	return {
		...facts.operation,
		actor_id: facts.modelCall?.actor_id,
		conversation_id:
			facts.modelCall?.conversation_id ?? facts.toolInvocation?.conversation_id,
		turn_id: facts.modelCall?.turn_id ?? facts.toolInvocation?.turn_id,
		flow_run_id:
			facts.modelCall?.flow_run_id ??
			facts.toolInvocation?.flow_run_id ??
			facts.typeScriptExecution?.flow_run_id ??
			facts.shellProcess?.flow_run_id,
		node_run_id:
			facts.modelCall?.node_run_id ??
			facts.toolInvocation?.node_run_id ??
			facts.typeScriptExecution?.node_run_id ??
			facts.shellProcess?.node_run_id,
		graph_snapshot_id:
			facts.modelCall?.graph_snapshot_id ??
			facts.toolInvocation?.graph_snapshot_id ??
			facts.typeScriptExecution?.graph_snapshot_id ??
			facts.shellProcess?.graph_snapshot_id,
		graph_node_id:
			facts.modelCall?.graph_node_id ??
			facts.toolInvocation?.graph_node_id ??
			facts.typeScriptExecution?.graph_node_id ??
			facts.shellProcess?.graph_node_id,
		attempt:
			facts.modelCall?.attempt ??
			facts.toolInvocation?.attempt ??
			facts.typeScriptExecution?.attempt,
	};
}

export async function readShellLiveOutputSnapshot(
	context: AppServerContext,
	operationId: string,
): Promise<ShellLiveOutputSnapshotReadDTO> {
	const shellProcess = await shellProcessByToolOperationSync(
		context.db,
		operationId,
	);
	if (!shellProcess) {
		return readForegroundShellLiveOutputSnapshot(context, operationId);
	}
	const controller = context.shellProcessController;
	const retainedRuntimeOwner = controller?.snapshot?.(shellProcess.process_ref);
	if (
		!isActiveShellOperationStatus(shellProcess.operation.operation_status) &&
		!retainedRuntimeOwner
	) {
		return {
			status: "not_active",
			session_id: context.sessionId,
			operation_id: operationId,
			process_ref: shellProcess.process_ref,
			operation_status: shellProcess.operation.operation_status,
			outcome: shellProcess.operation.outcome ?? "unknown",
			process: shellProcessDetailDTO(context, shellProcess),
		};
	}
	const source =
		context.shellProcessSnapshotSource ?? context.shellProcessNaturalExitSource;
	if (!source) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			operation_id: operationId,
			process_ref: shellProcess.process_ref,
			error: {
				code: "shell_process_live_output_unavailable",
				message: "No shell process snapshot source is configured.",
			},
		};
	}
	const snapshot = source.snapshot(shellProcess.process_ref);
	if (!snapshot) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			operation_id: operationId,
			process_ref: shellProcess.process_ref,
			error: {
				code: "shell_process_snapshot_unavailable",
				message:
					"Shell process is active in storage but no supervisor snapshot is available.",
			},
		};
	}
	if (snapshot.process_ref !== shellProcess.process_ref) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			operation_id: operationId,
			process_ref: shellProcess.process_ref,
			error: {
				code: "shell_process_snapshot_mismatch",
				message:
					"Shell process snapshot source returned a different process ref.",
				details: {
					expected_process_ref: shellProcess.process_ref,
					actual_process_ref: snapshot.process_ref,
				},
			},
		};
	}
	const command = materializeUserVisibleToolText(shellProcess.command);
	const shell = shellProcess.shell
		? materializeUserVisibleToolText(shellProcess.shell)
		: undefined;
	return {
		status: "ok",
		session_id: context.sessionId,
		operation_id: operationId,
		process_ref: shellProcess.process_ref,
		storage_operation_status: shellProcess.operation.operation_status,
		storage_outcome: shellProcess.operation.outcome,
		runtime_snapshot_status: snapshot.status,
		command: command.text || undefined,
		command_omitted: command.omitted || undefined,
		command_omitted_chars: command.omittedChars || undefined,
		cwd_summary: operationPathSummaryDTO(shellProcess.cwd, context),
		shell: shell?.text || undefined,
		shell_omitted: shell?.omitted || undefined,
		shell_omitted_chars: shell?.omittedChars || undefined,
		runtime_duration_ms: snapshot.duration_ms,
		stdout: shellLiveOutputStreamDTO(snapshot.stdout, context),
		stderr: shellLiveOutputStreamDTO(snapshot.stderr, context),
		console: context.shellConsoleSource?.consoleSnapshot(shellProcess.process_ref)?.console,
		stream_id: shellOutputStreamId(shellProcess.process_ref),
		...(isActiveShellOperationStatus(shellProcess.operation.operation_status)
			? {}
			: { durable_terminal: true as const }),
		read_model_hints: [operationDetailReadModelHint(context, operationId)],
	};
}

/**
 * A foreground command has no managed process; while it runs, its console
 * output is read by the internal process ref of its Tool call.
 */
function readForegroundShellLiveOutputSnapshot(
	context: AppServerContext,
	operationId: string,
): ShellLiveOutputSnapshotReadDTO {
	const invocation = context.db.sqlite
		.prepare(`SELECT ti.tool_id, o.operation_status, o.outcome
			FROM tool_invocations ti JOIN operations o ON o.operation_id=ti.tool_invocation_id
			WHERE ti.tool_invocation_id=?`)
		.get(operationId) as
		| {
				tool_id: string;
				operation_status: "starting" | "running" | "finished" | "crashed";
				outcome: string | null;
		  }
		| null
		| undefined;
	if (!invocation || invocation.tool_id !== SHELL_EXEC_TOOL_ID) {
		return {
			status: "not_found",
			session_id: context.sessionId,
			operation_id: operationId,
		};
	}
	const processRef = shellProcessRefForToolInvocation(operationId);
	if (!isActiveShellOperationStatus(invocation.operation_status)) {
		return {
			status: "not_active",
			session_id: context.sessionId,
			operation_id: operationId,
			process_ref: processRef,
			operation_status: invocation.operation_status as "finished" | "crashed",
			outcome: invocation.outcome ?? "unknown",
		};
	}
	const live = context.shellConsoleSource?.consoleSnapshot(processRef);
	if (!live) {
		return {
			status: "unavailable",
			session_id: context.sessionId,
			operation_id: operationId,
			process_ref: processRef,
			error: {
				code: "shell_console_not_running",
				message: "The command has not started yet or has just ended.",
			},
		};
	}
	return {
		status: "ok",
		session_id: context.sessionId,
		operation_id: operationId,
		process_ref: processRef,
		storage_operation_status: invocation.operation_status,
		storage_outcome: invocation.outcome ?? undefined,
		runtime_snapshot_status: live.status,
		runtime_duration_ms: live.duration_ms,
		console: live.console,
		stream_id: shellOutputStreamId(processRef),
		read_model_hints: [operationDetailReadModelHint(context, operationId)],
	};
}

export async function getShellLiveOutputSnapshotRoute(
	context: AppServerContext,
	params: ShellLiveOutputSnapshotRouteParams,
): Promise<ShellLiveOutputSnapshotRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				operation_id: params.operationId,
			},
		};
	}
	const body = await readShellLiveOutputSnapshot(context, params.operationId);
	if (body.status === "not_found") return { http_status: 404, body };
	if (body.status === "unavailable") {
		return { http_status: 503, body };
	}
	return { http_status: 200, body };
}

function shellLiveOutputStreamDTO(
	output: { text: string; bytes: number; truncated: boolean },
	context: AppServerContext,
) {
	const text = materializeUserVisibleToolText(output.text);
	return {
		text: text.text,
		bytes: output.bytes,
		truncated: output.truncated,
		text_omitted: text.omitted || undefined,
		text_omitted_chars: text.omittedChars || undefined,
	};
}
