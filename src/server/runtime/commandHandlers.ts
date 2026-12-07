import { readTeammateNames } from "../settings/teammateNames";
import { type CommandResultDTO, commandResultDTOSchema, materializeUserVisibleRuntimeText } from "../../core";
import type { GraphSnapshotDocument } from "../../graph";
import { graphSnapshotDocumentForPreview } from "../graphs/graphPreviewStore";
import {
	readCommandByClientIdSync,
	readCommandByIdSync,
	stableJson,
	type StorageTransaction,
} from "../../storage";
import { answerInputRequestCommand } from "../flowRuns/flowCommandHandlers";
import {
	createGraphSnapshotInTx,
	createGraphWithSnapshotInTx,
	selectGraphSnapshotInTx,
} from "../../storage";
import {
	currentIso,
	getGraphPreviewStore,
	graphPreviewConfirmationFailure,
	graphPreviewDTO,
	graphPreviewReadModelHint,
	captainConversationRuntimeRef,
	captainUserMessageReadModelHint,
	captainUserMessageReadModelHintFromJson,
	captainUserMessageResultRef,
	captainUserMessageResultRefFromJson,
} from "../readModel/sharedReadHelpers";
import type {
	AppServerContext,
	GraphPreviewRecord,
	GraphPreviewStore,
} from "../bootstrap/contextTypes";
import {
	admitCaptainUserMessageCommand,
	type CaptainSubmitAdmission,
} from "../captain/captainQueueAuthority";
import {
	parseGraphPreviewConfirmRouteBody,
	parseCaptainTurnControlRouteBody,
	parseCaptainUserMessageRouteBody,
} from "../http/routeBodyParsers";
import type {
	ConfirmGraphPreviewCommandInput,
	GraphPreviewReadDTO,
	GraphPreviewReadRouteParams,
	GraphPreviewReadRouteResponse,
	GraphPreviewRouteParams,
	GraphPreviewRouteResponse,
} from "../graphs/graphPreviewRouteContracts";
import type {
	CaptainTurnControlCommandInput,
	CaptainTurnControlRouteParams,
	CaptainTurnControlRouteResponse,
	CaptainUserMessageCommandInput,
	CaptainUserMessageRouteParams,
	CaptainUserMessageRouteResponse,
} from "../captain/captainMessageRouteContracts";

function captainAuthorityConfig(context: AppServerContext) {
	return {
		db: context.db,
		sessionId: context.sessionId,
		projectRoot: context.projectRoot ?? context.db.session.project_root,
		now: context.now,
	};
}

function captainCommandFailureWithoutMutation(
	commandId: string,
	commandType: string,
	context: AppServerContext,
	code: string,
	message: string,
): CommandResultDTO {
	return commandResultDTOSchema.parse({
		status: "failed",
		command_id: commandId,
		command_type: commandType,
		error: { code, message: materializeUserVisibleRuntimeText(message).text },
		read_model_hint: { kind: "session_page", session_id: context.sessionId },
	});
}

/**
 * The Captain questionnaire a message answers. A retried request keeps the route it took the first time; a new
 * text-only message answers the oldest pending questionnaire Captain itself asked in this conversation (not an
 * AINode's or InputNode's question shown on the Captain page).
 */
function captainQuestionnaireAnsweredBy(context: AppServerContext, input: CaptainUserMessageCommandInput): string | undefined {
	const previous = readCommandByClientIdSync(context.db, input.clientCommandId);
	if (previous) return previous.command_type === "input.answer" ? previous.target_input_request_id ?? undefined : undefined;
	if (input.inputContent?.parts.some((part) => part.type !== "text") || !input.messageText.trim()) return undefined;
	const row = context.db.sqlite.prepare(`
		SELECT request.input_request_id FROM input_requests request
		JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
		JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
		JOIN turns turn_row ON turn_row.turn_id=call.turn_id
		JOIN actors actor ON actor.actor_id=turn_row.actor_id
		WHERE request.status='pending' AND actor.actor_kind='captain' AND turn_row.conversation_id=?
		ORDER BY tool.rowid LIMIT 1
	`).get(input.conversationId) as { input_request_id: string } | null | undefined;
	return row?.input_request_id;
}

export async function submitCaptainUserMessageCommand(
	context: AppServerContext,
	input: CaptainUserMessageCommandInput,
	options: { completion: "admitted" | "settled" } = { completion: "settled" },
): Promise<CommandResultDTO> {
	if (!context.captainInteractionService) {
		return captainCommandFailureWithoutMutation(
			input.clientCommandId,
			"captain_turn.submit",
			context,
			"captain_interaction_service_missing",
			"Captain interaction service is required.",
		);
	}
	// While Captain's own questionnaire waits, an ordinary message is its plain-text answer:
	// queued behind the waiting Turn it would only wait for the questionnaire it answers.
	const answered = captainQuestionnaireAnsweredBy(context, input);
	if (answered)
		return answerInputRequestCommand(context, {
			inputRequestId: answered,
			answer: input.messageText,
			clientCommandId: input.clientCommandId,
			requestedBy: input.requestedBy,
		});
	let admission: CaptainSubmitAdmission;
	try {
		admission = admitCaptainUserMessageCommand(
			captainAuthorityConfig(context),
			{ ...input, reportTeammateNames: input.inputContent?.parts.some(part => part.type === "restart_report") ? await readTeammateNames(context) : undefined },
		);
	} catch (error) {
		return captainCommandFailureWithoutMutation(
			input.clientCommandId,
			"captain_turn.submit",
			context,
			"captain_authority_rejected",
			error instanceof Error ? error.message : String(error),
		);
	}

	if (admission.kind === "already_applied") {
		return commandResultDTOSchema.parse({
			status: "already_applied",
			current_ref: captainUserMessageResultRefFromJson(
				context,
				admission.result_ref_json,
			),
			read_model_hint: captainUserMessageReadModelHintFromJson(
				context,
				admission.result_ref_json,
			),
		});
	}
	if (admission.kind === "retry_same") {
		try {
			const waiting = options.completion === "settled"
				? context.captainInteractionService.waitForCommand?.(admission.commandId, { conversationId: input.conversationId })
				: undefined;
			const kick = Promise.resolve().then(() => context.captainInteractionService?.kickCaptainQueue?.(input.conversationId));
			void kick.catch((error) => console.error("[nimblings] Captain retry dispatch failed:", error));
			if (waiting) await waiting;
			else if (options.completion === "settled") await kick;
		} catch {
			// The durable command status below is the only retry result authority.
		}
		const retried = readCommandByIdSync(context.db, admission.commandId);
		if (retried?.status === "applied") {
			const appliedTurn = retried.applied_turn_id
				? (context.db.sqlite
						.prepare("SELECT status FROM turns WHERE turn_id=?")
						.get(retried.applied_turn_id) as { status: string } | undefined)
				: undefined;
			if (appliedTurn?.status !== "completed") {
				if (
					appliedTurn &&
					!["failed", "cancelled", "interrupted"].includes(appliedTurn.status)
				) {
					return commandResultDTOSchema.parse({
						status: "accepted",
						command_id: retried.command_id,
						command_type: "captain_turn.submit",
						target_ref: captainConversationRuntimeRef(
							context,
							input.conversationId,
						),
						read_model_hint: {
							kind: "session_timeline",
							session_id: context.sessionId,
						},
					});
				}
				return captainCommandFailureWithoutMutation(
					retried.command_id,
					"captain_turn.submit",
					context,
					"captain_user_message_failed",
					`The authoritative Captain Turn settled as ${appliedTurn?.status ?? "missing"}.`,
				);
			}
			const resultJson = {
				...(retried.target_conversation_id
					? { conversation_id: retried.target_conversation_id }
					: {}),
				...(retried.input_item_id
					? { user_message_id: retried.input_item_id }
					: {}),
				...(retried.applied_turn_id
					? { turn_id: retried.applied_turn_id }
					: {}),
			};
			return commandResultDTOSchema.parse({
				status: "already_applied",
				current_ref: captainUserMessageResultRefFromJson(context, resultJson),
				read_model_hint: captainUserMessageReadModelHintFromJson(
					context,
					resultJson,
				),
			});
		}
		if (retried?.status === "failed" || retried?.status === "cancelled") {
			return commandResultDTOSchema.parse({
				status: "failed",
				command_id: retried.command_id,
				command_type: "captain_turn.submit",
				error: {
					code: retried.status === "cancelled" ? "queue_item_cancelled" : retried.failure_code ?? "captain_user_message_failed",
					message: "The authoritative Captain command failed while retrying.",
				},
				read_model_hint: {
					kind: "session_page",
					session_id: context.sessionId,
				},
			});
		}
		return commandResultDTOSchema.parse({
			status: "accepted",
			command_id: admission.commandId,
			command_type: "captain_turn.submit",
			target_ref: captainConversationRuntimeRef(context, input.conversationId),
			read_model_hint: {
				kind: "session_timeline",
				session_id: context.sessionId,
			},
		});
	}
	if (admission.kind === "failed_existing") {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: admission.commandId,
			command_type: "captain_turn.submit",
			error: {
				code: typeof admission.diagnostics?.code === "string" ? admission.diagnostics.code : "captain_user_message_failed",
				message:
					typeof admission.diagnostics?.message === "string"
						? materializeUserVisibleRuntimeText(admission.diagnostics.message).text
						: "The authoritative Captain command previously failed.",
			},
			read_model_hint: { kind: "session_page", session_id: context.sessionId },
		});
	}
	if (admission.kind === "command_conflict") {
		return commandResultDTOSchema.parse({
			status: "command_conflict",
			existing_command_id: admission.commandId,
			reason: "request_hash_mismatch",
		});
	}
	try {
		if (options.completion === "admitted") {
			void Promise.resolve().then(() => context.captainInteractionService?.submitUserMessage(
				admission.input, admission.persisted, { completion: "admitted" },
			)).catch((error) => console.error("[nimblings] Accepted Captain input dispatch failed:", error));
			return commandResultDTOSchema.parse({
				status: "accepted", command_id: admission.input.commandId,
				command_type: "captain_turn.submit",
				target_ref: captainConversationRuntimeRef(context, input.conversationId),
				read_model_hint: { kind: "session_timeline", session_id: context.sessionId },
			});
		}
		const completed = await context.captainInteractionService.submitUserMessage(
			admission.input,
			admission.persisted,
			{ completion: "settled" },
		);
		const authoritative = readCommandByIdSync(
			context.db,
			admission.input.commandId,
		);
		const appliedTurn = authoritative?.applied_turn_id
			? (context.db.sqlite
					.prepare("SELECT status FROM turns WHERE turn_id=?")
					.get(authoritative.applied_turn_id) as { status: string } | undefined)
			: undefined;
		if (
			authoritative?.status === "queued" ||
			(authoritative?.status === "applied" &&
				appliedTurn &&
				!["completed", "failed", "cancelled", "interrupted"].includes(
					appliedTurn.status,
				))
		) {
			return commandResultDTOSchema.parse({
				status: "accepted",
				command_id: authoritative.command_id,
				command_type: "captain_turn.submit",
				target_ref: captainConversationRuntimeRef(context, input.conversationId),
				read_model_hint: {
					kind: "session_timeline",
					session_id: context.sessionId,
				},
			});
		}
		if (authoritative?.status !== "applied") {
			if (authoritative?.status === "cancelled") return captainCommandFailureWithoutMutation(
				authoritative.command_id, "captain_turn.submit", context, "queue_item_cancelled",
				"This queued input was cancelled or replaced.",
			);
			throw new Error(
				`Captain Command ${admission.input.commandId} did not reach an authoritative applied state.`,
			);
		}
		if (appliedTurn?.status !== "completed") {
			return captainCommandFailureWithoutMutation(
				authoritative.command_id,
				"captain_turn.submit",
				context,
				"captain_user_message_failed",
				`The authoritative Captain Turn settled as ${appliedTurn?.status ?? "missing"}.`,
			);
		}
		const durableCompleted = authoritative.applied_turn_id
			? {
					...completed,
					assistantMessageId:
						completed.assistantMessageId ??
						(
							context.db.sqlite
								.prepare(`
									SELECT item_id FROM conversation_items
									WHERE producer_turn_id=? AND item_kind='assistant_output'
									ORDER BY item_ordinal DESC LIMIT 1
								`)
								.get(authoritative.applied_turn_id) as
								| { item_id: string }
								| undefined
						)?.item_id,
				}
			: completed;
		return commandResultDTOSchema.parse({
			status: "completed",
			command_id: admission.input.commandId,
			command_type: "captain_turn.submit",
			result_ref: captainUserMessageResultRef(context, durableCompleted),
			read_model_hint: captainUserMessageReadModelHint(context, durableCompleted),
		});
	} catch (error) {
		return captainCommandFailureWithoutMutation(
			admission.input.commandId,
			"captain_turn.submit",
			context,
			"captain_user_message_failed",
			error instanceof Error ? error.message : String(error),
		);
	}
}

export async function confirmGraphPreviewCommand(
	context: AppServerContext,
	input: ConfirmGraphPreviewCommandInput,
): Promise<CommandResultDTO> {
	const store = getGraphPreviewStore(context);
	const preview = await store.read(input.previewId);
	if (!preview) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: `cmd_graph_preview_missing_${input.clientCommandId}`,
			command_type: "graph_preview.confirm",
			error: {
				code: "graph_preview_not_found",
				message: `Missing graph preview ${input.previewId}.`,
			},
			read_model_hint: { kind: "session_page", session_id: context.sessionId },
		});
	}
	if (preview.graph_id !== input.graphId) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: `cmd_graph_preview_wrong_graph_${input.clientCommandId}`,
			command_type: "graph_preview.confirm",
			error: {
				code: "graph_preview_wrong_graph",
				message:
					"The selected GraphPreview does not belong to the explicit Graph.",
				details: {
					graph_id: input.graphId,
					graph_preview_id: input.previewId,
				},
			},
			read_model_hint: graphPreviewReadModelHint(context, input.previewId),
		});
	}

	if (preview.confirmed_graph_version_id) {
		return commandResultDTOSchema.parse({
			status: "already_applied",
			current_ref: {
				kind: "graph_version",
				session_id: context.sessionId,
				graph_version_id: preview.confirmed_graph_version_id,
			},
			read_model_hint: {
				kind: "graph_version_page",
				session_id: context.sessionId,
				graph_version_id: preview.confirmed_graph_version_id,
			},
		});
	}

	// Graph confirmation is a Graph/Snapshot mutation, not a durable execution
	// Command. The client id remains the HTTP response correlation id only.
	const commandId = input.clientCommandId;
	const failure = graphPreviewConfirmationFailure(preview, input.previewHash);
	if (failure) {
		return commandResultDTOSchema.parse({
			status: "failed",
			command_id: commandId,
			command_type: "graph_preview.confirm",
			error: failure,
			read_model_hint: graphPreviewReadModelHint(context, input.previewId),
		});
	}
	const confirmedAt = currentIso();
	const graphSnapshotId = publishConfirmedGraphSnapshot(
		context,
		preview,
		confirmedAt,
	);

	return completeGraphPreviewConfirmation(
		context,
		store,
		input.previewId,
		commandId,
		graphSnapshotId,
		confirmedAt,
	);
}

function publishConfirmedGraphSnapshot(
	context: AppServerContext,
	preview: GraphPreviewRecord,
	confirmedAt: string,
): string {
	const publish = (tx: StorageTransaction) => {
		const normalizedDocument = normalizedGraphJson(preview);
		const existing = tx.sqlite
			.prepare(
				"SELECT graph_id, graph_json FROM graph_snapshots WHERE graph_snapshot_id=?",
			)
			.get(preview.graph_snapshot_id) as
			| { graph_id: string; graph_json: string }
			| undefined;
		if (existing) {
			if (
				existing.graph_id !== preview.graph_id ||

				existing.graph_json !== stableJson(normalizedDocument)
			) {
				throw new Error("GraphSnapshot identity conflicts with this Preview.");
			}
			selectGraphSnapshotInTx(
				tx,
				preview.graph_id,
				preview.graph_snapshot_id,
				confirmedAt,
			);
			return preview.graph_snapshot_id;
		}

		const graph = tx.sqlite
			.prepare("SELECT graph_id FROM graphs WHERE graph_id=?")
			.get(preview.graph_id);
		if (!graph) {
			createGraphWithSnapshotInTx(tx, {
				graph_id: preview.graph_id,
				graph_snapshot_id: preview.graph_snapshot_id,
				graph_json: normalizedDocument,
				created_at: confirmedAt,
			});
		} else {
			createGraphSnapshotInTx(tx, {
				graph_id: preview.graph_id,
				graph_snapshot_id: preview.graph_snapshot_id,
				graph_json: normalizedDocument,
				select: true,
				created_at: confirmedAt,
			});
		}
		return preview.graph_snapshot_id;
	};
	return context.db.transactionImmediate
		? context.db.transactionImmediate(publish)
		: context.db.transaction(publish);
}

function normalizedGraphJson(preview: GraphPreviewRecord): GraphSnapshotDocument {
	return JSON.parse(
		stableJson(graphSnapshotDocumentForPreview(preview)),
	) as GraphSnapshotDocument;
}

async function completeGraphPreviewConfirmation(
	context: AppServerContext,
	store: GraphPreviewStore,
	previewId: string,
	commandId: string,
	graphSnapshotId: string,
	confirmedAt: string,
): Promise<CommandResultDTO> {
	await store.markConfirmed(previewId, graphSnapshotId, confirmedAt);
	return commandResultDTOSchema.parse({
		status: "completed",
		command_id: commandId,
		command_type: "graph_preview.confirm",
		result_ref: {
			kind: "graph_version",
			session_id: context.sessionId,
			graph_version_id: graphSnapshotId,
		},
		read_model_hint: {
			kind: "graph_version_page",
			session_id: context.sessionId,
			graph_version_id: graphSnapshotId,
		},
	});
}

export async function readGraphPreview(
	context: AppServerContext,
	graphPreviewId: string,
): Promise<GraphPreviewReadDTO> {
	const record = await getGraphPreviewStore(context).read(graphPreviewId);
	if (!record) {
		return {
			status: "not_found",
			session_id: context.sessionId,
			graph_preview_id: graphPreviewId,
		};
	}
	return await graphPreviewDTO(context, record);
}

export async function getGraphPreviewRoute(
	context: AppServerContext,
	params: GraphPreviewReadRouteParams,
): Promise<GraphPreviewReadRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
				graph_preview_id: params.graphPreviewId,
			},
		};
	}
	const body = await readGraphPreview(context, params.graphPreviewId);
	return {
		http_status: body.status === "not_found" ? 404 : 200,
		body,
	};
}

export async function postCaptainUserMessageRoute(
	context: AppServerContext,
	params: CaptainUserMessageRouteParams,
	body: unknown,
	options: { completion: "admitted" | "settled" } = { completion: "settled" },
): Promise<CaptainUserMessageRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	const parsed = parseCaptainUserMessageRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await submitCaptainUserMessageCommand(context, {
			clientCommandId: parsed.clientCommandId,
			messageText: parsed.messageText,
			inputContent: parsed.inputContent,
			captainPendingTurn: parsed.captainPendingTurn,
			conversationId: parsed.conversationId,
			requestedBy: parsed.requestedBy,
		}, options),
	};
}

export async function postCaptainTurnControlRoute(
	context: AppServerContext,
	params: CaptainTurnControlRouteParams,
	body: unknown,
	action: CaptainTurnControlCommandInput["action"],
): Promise<CaptainTurnControlRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: { status: "not_found", session_id: params.sessionId },
		};
	}
	const parsed = parseCaptainTurnControlRouteBody(context, params, body, action);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}
	if (!context.captainInteractionService?.controlTurn) {
		return {
			http_status: 200,
			body: captainCommandFailureWithoutMutation(
				parsed.clientCommandId,
				`captain_turn.${action}`,
				context,
				"captain_turn_control_unavailable",
				"Captain Turn control is unavailable.",
			),
		};
	}
	return {
		http_status: 200,
		body: await context.captainInteractionService.controlTurn({
			...parsed,
			action,
		}),
	};
}

export async function postGraphPreviewConfirmRoute(
	context: AppServerContext,
	params: GraphPreviewRouteParams,
	body: unknown,
): Promise<GraphPreviewRouteResponse> {
	if (params.sessionId !== context.sessionId) {
		return {
			http_status: 404,
			body: {
				status: "not_found",
				session_id: params.sessionId,
			},
		};
	}

	const parsed = parseGraphPreviewConfirmRouteBody(context, body);
	if (parsed.status === "invalid_request") {
		return { http_status: 400, body: parsed };
	}

	return {
		http_status: 200,
		body: await confirmGraphPreviewCommand(context, {
			clientCommandId: parsed.clientCommandId,
			graphId: parsed.graphId,
			previewId: parsed.previewId,
			confirmed: true,
			previewHash: parsed.previewHash,
			source: parsed.source,
			requestedBy: parsed.requestedBy,
		}),
	};
}
