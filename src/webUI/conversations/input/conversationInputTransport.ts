import { z } from "zod";
import { commandResultDTOSchema, type CommandResultDTO } from "../../../core";
import { runtimeRefSchema } from "../../../core";
import { parseQueueManagementRequest } from "../../../core";
import type { QueueManagementAction, QueueManagementPayload } from "../../../server";
import type { CommandRequestedBy } from "../../data/commandClient";
import type { ReadInvalidation } from "../../data/liveInvalidation";
import { admitProductCommandRequest, snapshotInputAnswerClientCommandOwnData } from "../../data/productCommandRequestContracts";
import type { JsonValue } from "../../../core";
import { retryAfterTime } from "../../data/networkRetry";

export type ConversationCommandContext = Readonly<{
	sessionId: string;
	clientCommandId: string;
	requestedBy: CommandRequestedBy;
}>;
type StripRequester<T> = T extends unknown ? Omit<T, "requested_by"> : never;
export type CommandBody<T> = Omit<T, "client_command_id" | "now">;
declare const preparedCommand: unique symbol;
export type PreparedConversationCommand = Readonly<{
	sessionId: string;
	clientCommandId: string;
	intent:
		| "send"
		| "answer"
		| "queue"
		| "steer"
		| "steer_action"
		| "interrupt"
		| "run_now"
		| "session_control";
	readonly [preparedCommand]: true;
}>;
export type ConversationTransportFailure = Readonly<{
	kind:
		| "network"
		| "aborted"
		| "http"
		| "invalid_response"
		| "rejected"
		| "conflict"
		| "stale";
	operation: "read" | "upload" | "command";
	code: string;
	message: string;
	httpStatus?: number;
	/** Earliest retry permitted by the service, including manual retries. */
	retryAt?: number;
	commandId?: string;
	disposition:
		| "same_command"
		| "retry_read"
		| "retry_upload"
		| "refresh_and_review"
		| "none";
	result?: CommandResultDTO;
}>;
export class ConversationTransportError extends Error {
	constructor(readonly failure: ConversationTransportFailure) {
		super(failure.message);
		this.name = "ConversationTransportError";
	}
}
export function conversationTransportFailure(
	error: unknown,
): ConversationTransportFailure | undefined {
	return error instanceof ConversationTransportError
		? error.failure
		: undefined;
}

type Wire = {
	path: string;
	body: string;
	conversationId?: string;
	queueScope?: string;
	commandId?: string;
};
const wires = new WeakMap<PreparedConversationCommand, Wire>();
export const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/);
export const sequenceSchema = z.number().int().nonnegative().safe();
const requesterSchema = z
	.object({
		actor_id: idSchema,
		conversation_id: idSchema.optional(),
		turn_id: idSchema.optional(),
	})
	.strict();
const contextSchema = z
	.object({
		sessionId: idSchema,
		clientCommandId: z.string().min(1).max(2048),
		requestedBy: requesterSchema,
	})
	.strict();
export const queueScopeSchema = z
	.string()
	.refine(
		(v) =>
			v === "session:flow" ||
			(v.startsWith("conversation:") &&
				idSchema.safeParse(v.slice(13)).success),
	);
export const enc = encodeURIComponent;
const queueTypes = {
	cancel: "queue.item.cancel",
	clear: "queue.clear",
	edit: "queue.item.edit",
	move: "queue.item.move",
	hold: "queue.hold",
	release: "queue.release",
} as const;

/** Read only own data descriptors. The dedicated budget does not alter legacy commands. */
export function ownData<T>(value: T): T {
	let nodes = 0,
		bytes = 0;
	const seen = new Set<object>();
	const copy = (v: unknown, depth: number): unknown => {
		if (++nodes > 2500 || depth > 10) throw new Error();
		if (typeof v === "string") {
			bytes += new TextEncoder().encode(v).length;
			if (bytes > 400 * 1024) throw new Error();
			return v;
		}
		if (
			v === null ||
			typeof v === "boolean" ||
			(typeof v === "number" && Number.isFinite(v))
		)
			return v;
		if (typeof v !== "object" || seen.has(v)) throw new Error();
		seen.add(v);
		try {
			const isArray = Array.isArray(v);
			const prototype = Object.getPrototypeOf(v);
			if (
				prototype !== (isArray ? Array.prototype : Object.prototype) &&
				prototype !== null
			)
				throw new Error();
			const keys = Reflect.ownKeys(v);
			if (keys.length > (isArray ? 129 : 32)) throw new Error();
			if (isArray) {
				const length = Object.getOwnPropertyDescriptor(v, "length")?.value;
				if (
					!Number.isInteger(length) ||
					length > 128 ||
					length < 0 ||
					keys.length !== length + 1
				)
					throw new Error();
				return Array.from({ length }, (_, i) => {
					const d = Object.getOwnPropertyDescriptor(v, String(i));
					if (!d || !Object.hasOwn(d, "value") || !d.enumerable)
						throw new Error();
					return copy(d.value, depth + 1);
				});
			}
			const out: Record<string, unknown> = Object.create(null);
			for (const key of keys) {
				if (typeof key !== "string" || key === "__proto__") throw new Error();
				const d = Object.getOwnPropertyDescriptor(v, key);
				if (!d || !Object.hasOwn(d, "value") || !d.enumerable)
					throw new Error();
				if (d.value !== undefined) out[key] = copy(d.value, depth + 1);
			}
			return out;
		} finally {
			seen.delete(v);
		}
	};
	return copy(value, 0) as T;
}
export function exactKeys(value: object, allowed: readonly string[]) {
	if (Object.keys(value).some((k) => !allowed.includes(k))) throw new Error();
}
export function prepare<T>(
	context: ConversationCommandContext,
	input: T,
	intent: PreparedConversationCommand["intent"],
	build: (
		ctx: ConversationCommandContext,
		value: T,
	) => {
		path: string;
		payload: object;
		conversationId?: string;
		queueScope?: string;
		commandId?: string;
	},
): PreparedConversationCommand {
	try {
		const ctx = contextSchema.parse(ownData(context));
		const built = build(ctx, ownData(input));
		const body = JSON.stringify({
			client_command_id: ctx.clientCommandId,
			payload: { ...built.payload, requested_by: ctx.requestedBy },
		});
		if (
			new TextEncoder().encode(body).length >
			(intent === "send" ? 1024 * 1024 : 2 * 1024 * 1024)
		)
			throw new Error();
		const prepared = Object.freeze({
			sessionId: ctx.sessionId,
			clientCommandId: ctx.clientCommandId,
			intent,
		}) as PreparedConversationCommand;
		wires.set(prepared, {
			path: built.path,
			body,
			conversationId: built.conversationId,
			queueScope: built.queueScope,
			commandId: built.commandId,
		});
		return prepared;
	} catch {
		throw failure("command", "rejected", "input_invalid", "none");
	}
}
export const sessionPath = (ctx: ConversationCommandContext) =>
	`/sessions/${enc(ctx.sessionId)}`;

/** Input answers retain their dedicated admission limits, including nested JSON. */
export function prepareInputRequestAnswer(
	context: ConversationCommandContext,
	input: Readonly<{ inputRequestId: string; answer: JsonValue }>,
): PreparedConversationCommand {
	try {
		const ctx = contextSchema.parse(ownData(context));
		const prototype = Object.getPrototypeOf(input);
		const requestId = Object.getOwnPropertyDescriptor(input, "inputRequestId");
		const answer = Object.getOwnPropertyDescriptor(input, "answer");
		if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(input).length !== 2 ||
			!requestId?.enumerable || !Object.hasOwn(requestId, "value") ||
			!answer?.enumerable || !Object.hasOwn(answer, "value")) throw new Error();
		const snapshot = snapshotInputAnswerClientCommandOwnData({
			inputRequestId: requestId.value,
			answer: answer.value,
			sessionId: ctx.sessionId,
			clientCommandId: ctx.clientCommandId,
			requestedBy: ctx.requestedBy,
		});
		if (!snapshot) throw new Error();
		const admitted = admitProductCommandRequest(
			{ kind: "input.answer", answer: snapshot.answer, requested_by: ctx.requestedBy },
			ctx.clientCommandId,
			{ kind: "input.answer", session_id: ctx.sessionId, input_request_id: snapshot.inputRequestId },
		);
		if (!admitted) throw new Error();
		const prepared = Object.freeze({ sessionId: ctx.sessionId, clientCommandId: ctx.clientCommandId, intent: "answer" }) as PreparedConversationCommand;
		wires.set(prepared, { path: admitted.path, body: JSON.stringify(admitted.body), conversationId: ctx.requestedBy.conversation_id });
		return prepared;
	} catch {
		throw failure("command", "rejected", "input_invalid", "none");
	}
}
export function prepareQueueManagement<A extends QueueManagementAction>(
	context: ConversationCommandContext,
	action: A,
	payload: StripRequester<QueueManagementPayload<A>>,
): PreparedConversationCommand {
	return prepare(context, payload, "queue", (ctx, value) => {
		if (!Object.hasOwn(queueTypes, action)) throw new Error();
		exactKeys(value, [
			"queue_scope",
			"expected_snapshot_event_seq",
			...{
				cancel: ["target_command_id"],
				clear: [],
				hold: [],
				release: [],
				edit: ["target_command_id", "input_content"],
				move: ["target_command_id", "before_command_id", "after_command_id"],
			}[action],
		]);
		const request = parseQueueManagementRequest({
			...value,
			command_type: queueTypes[action],
			client_command_id: ctx.clientCommandId,
		});
		queueScopeSchema.parse(request.queue_scope);
		const {
			command_type: ignoredType,
			client_command_id: ignoredId,
			now: ignoredNow,
			...body
		} = request;
		return {
			path: `${sessionPath(ctx)}/queue/${action}`,
			payload: body,
			queueScope: request.queue_scope,
			commandId:
				"target_command_id" in request ? request.target_command_id : undefined,
		};
	});
}
export function prepareSessionExecutionControl(
	context: ConversationCommandContext,
	request: { action: "pause" | "continue"; expectedControlSequence: number },
): PreparedConversationCommand {
	return prepare(context, request, "session_control", (ctx, value) => {
		exactKeys(value, ["action", "expectedControlSequence"]);
		if (value.action !== "pause" && value.action !== "continue")
			throw new Error();
		sequenceSchema.parse(value.expectedControlSequence);
		return {
			path: `${sessionPath(ctx)}/${value.action}`,
			payload: { expected_control_sequence: value.expectedControlSequence },
		};
	});
}

const staleCodes = new Set([
	"queue_snapshot_stale",
	"queue_item_not_queued",
	"queue_item_not_editable",
	"queue_guide_source_stale",
	"queue_timestamp_stale",
	"queue_neighbor_stale",
	"interrupt_queue_stale",
	"interrupt_selected_stale",
	"interrupt_target_stale",
	"steer_target_stale",
	"steer_state_stale",
	"session_control_stale",
]);
const refreshCodes = new Set([
	"session_execution_paused",
	"session_paused",
	"steer_runtime_unavailable",
	"steer_runtime_unsupported",
	"steer_session_paused",
	"steer_retarget_unavailable",
	"interrupt_runtime_unavailable",
	"queue_scope_unavailable",
	"queue_scope_not_found",
	"cleanup_runtime_unavailable",
]);
const messages: Record<string, string> = {
	input_invalid: "Input or target is invalid. Review it before sending.",
	network_error:
		"Connection interrupted. Retry the same request to check its result.",
	request_aborted:
		"Request interrupted. Its server result may still be pending.",
	request_timeout:
		"The request timed out. Its server result may still be pending.",
	invalid_response: "The server returned an unreadable response.",
	request_hash_mismatch:
		"This request ID already belongs to a different command.",
	cleanup_retry_required:
		"Interruption cleanup needs another attempt. Retry this same command.",
	interrupt_cleanup_retry_required:
		"Interruption cleanup needs another attempt. Retry this same command.",
	cleanup_runtime_unavailable:
		"The local cleanup runtime is unavailable. Retry this Command when it is available.",
	runtime_notice_in_node_room:
		"A runtime notice waits until the Teammate has left the graph node.",
	delegation_target_stale:
		"The delegated task is no longer active. Review the conversation before sending again.",
	IMAGE_TOO_LARGE: "The image exceeds the 20 MiB limit.",
	INPUT_UPLOAD_CAPACITY:
		"The Session has too many staged images. Try again later.",
	INPUT_IMAGE_UNSUPPORTED: "Use a PNG, JPEG or WebP image.",
	INPUT_UPLOAD_EXPIRED:
		"An image upload expired. Review and upload it again before a new submission.",
};
const readMessages: Record<string, string> = {
	network_error: "Connection interrupted while refreshing. Try refreshing again.",
	request_aborted: "Refresh was interrupted.",
	request_timeout: "Refreshing timed out. Try refreshing again.",
};

export function shouldRetryQueueRead(failureCount: number, error: unknown): boolean {
	if (failureCount >= 2) return false;
	const info = conversationTransportFailure(error);
	if (!info) return false;
	if (info.code === "network_error" || info.code === "request_timeout") return true;
	if (
		info.kind === "http" &&
		info.httpStatus !== undefined &&
		(info.httpStatus === 429 || (info.httpStatus >= 502 && info.httpStatus <= 504))
	) {
		return true;
	}
	return false;
}

export function queueReadRetryDelay(attempt: number): number {
	return Math.min(250 * 2 ** attempt, 1000);
}

export function failure(
	operation: ConversationTransportFailure["operation"],
	kind: ConversationTransportFailure["kind"],
	code: string,
	disposition: ConversationTransportFailure["disposition"],
	extra: Partial<ConversationTransportFailure> = {},
): ConversationTransportError {
	const safeCode = /^[a-zA-Z0-9_.:-]{1,128}$/.test(code)
		? code
		: "request_failed";
	const message = staleCodes.has(safeCode)
		? "The target or queue changed. Refresh and review before making a new request."
		: refreshCodes.has(safeCode)
			? "This action is currently unavailable. Refresh its execution state."
			: ((operation === "read" ? readMessages[safeCode] : undefined) ??
				messages[safeCode] ??
				(operation === "upload"
					? "Image upload failed. Review the image and try again."
					: operation === "read"
						? "Could not load the current state. Refresh and try again."
						: "The command could not be applied. Review its current state."));
	return new ConversationTransportError(
		Object.freeze({
			...extra,
			operation,
			kind,
			code: safeCode,
			message,
			disposition,
		}),
	);
}
function retryDisposition(
	operation: ConversationTransportFailure["operation"],
) {
	return operation === "command"
		? "same_command"
		: operation === "read"
			? "retry_read"
			: "retry_upload";
}
export function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
export function httpFailure(
	operation: ConversationTransportFailure["operation"],
	status: number,
	value: unknown,
	retryAt?: number,
): ConversationTransportError {
	const body = record(value),
		error = record(body.error);
	const code =
		typeof error.code === "string"
			? error.code
			: typeof body.code === "string"
				? body.code
				: "request_failed";
	return failure(
		operation,
		staleCodes.has(code) ? "stale" : "http",
		code,
		staleCodes.has(code) || refreshCodes.has(code)
			? "refresh_and_review"
			: status >= 500 || status === 408 || status === 429
				? retryDisposition(operation)
				: "none",
		{ httpStatus: status, retryAt },
	);
}
export type ConversationReadOptions = {
	signal?: AbortSignal;
	timeoutMs?: number;
};
export async function requestJson(
	path: string,
	operation: ConversationTransportFailure["operation"],
	init: RequestInit,
	options: ConversationReadOptions = {},
): Promise<{ response: Response; body: unknown }> {
	const controller = new AbortController();
	const abort = () => controller.abort();
	const timeoutMs = options.timeoutMs ?? 30_000;
	let timedOut = false;
	if (options.signal?.aborted) controller.abort();
	options.signal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	try {
		const response = await fetch(path, { ...init, signal: controller.signal });
		const text = await response.text();
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			if (!response.ok) throw httpFailure(operation, response.status, {}, retryAfterTime(response.headers.get("retry-after")));
			throw failure(
				operation,
				"invalid_response",
				"invalid_response",
				retryDisposition(operation),
				{ httpStatus: response.status },
			);
		}
		return { response, body };
	} catch (error) {
		if (error instanceof ConversationTransportError) throw error;
		throw failure(
			operation,
			controller.signal.aborted ? "aborted" : "network",
			timedOut
				? "request_timeout"
				: controller.signal.aborted
					? "request_aborted"
					: "network_error",
			retryDisposition(operation),
		);
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", abort);
	}
}
export async function submitPreparedConversationCommand(
	prepared: PreparedConversationCommand,
	options: { signal?: AbortSignal } = {},
): Promise<CommandResultDTO> {
	const wire = wires.get(prepared);
	if (!wire) throw failure("command", "rejected", "input_invalid", "none");
	const { response, body } = await requestJson(
		wire.path,
		"command",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: wire.body,
		},
		options,
	);
	return parseCommandResponse(prepared.sessionId, response, body);
}

function parseCommandResponse(
	sessionId: string,
	response: Response,
	body: unknown,
	expectedCommandId?: string,
): CommandResultDTO {
	const parsed = commandResultDTOSchema.safeParse(body);
	if (!parsed.success) {
		if (!response.ok) throw httpFailure("command", response.status, body, retryAfterTime(response.headers.get("retry-after")));
		throw failure(
			"command",
			"invalid_response",
			"invalid_response",
			"same_command",
			{ httpStatus: response.status },
		);
	}
	const result = parsed.data;
	if (expectedCommandId !== undefined) {
		const actual =
			"command_id" in result
				? result.command_id
				: result.status === "already_applied" &&
						result.current_ref.kind === "command"
					? result.current_ref.command_id
					: undefined;
		if (actual !== expectedCommandId)
			throw failure(
				"command",
				"invalid_response",
				"invalid_response",
				"same_command",
			);
	}
	const refs = [
		"target_ref" in result ? result.target_ref : undefined,
		"result_ref" in result ? result.result_ref : undefined,
		"current_ref" in result ? result.current_ref : undefined,
		"existing_result_ref" in result ? result.existing_result_ref : undefined,
		"read_model_hint" in result ? result.read_model_hint : undefined,
	];
	if (refs.some((ref) => ref && ref.session_id !== sessionId))
		throw failure(
			"command",
			"invalid_response",
			"invalid_response",
			"same_command",
		);
	if (result.status === "command_conflict")
		throw failure("command", "conflict", result.reason, "none", {
			httpStatus: response.status,
			commandId: result.existing_command_id,
			result,
		});
	if (result.status === "failed") {
		const code = result.error.code;
		const safe = failure(
			"command",
			staleCodes.has(code) ? "stale" : "rejected",
			code,
			staleCodes.has(code) || refreshCodes.has(code)
				? "refresh_and_review"
				: response.status >= 500 || response.status === 408 || response.status === 429 || code === "cleanup_retry_required" ||
						code === "interrupt_cleanup_retry_required"
					? "same_command"
					: "none",
			{ httpStatus: response.status, commandId: result.command_id, retryAt: retryAfterTime(response.headers.get("retry-after")) },
		);
		const commandRef = runtimeRefSchema.safeParse(
			result.error.details?.command_ref,
		);
		const safeResult: CommandResultDTO = {
			...result,
			error: {
				code: safe.failure.code,
				message: safe.message,
				...(commandRef.success &&
				commandRef.data.kind === "command" &&
				commandRef.data.session_id === sessionId &&
				commandRef.data.command_id === result.command_id
					? { details: { command_ref: commandRef.data } }
					: {}),
			},
		};
		throw new ConversationTransportError(
			Object.freeze({ ...safe.failure, result: safeResult }),
		);
	}
	if (!response.ok) throw httpFailure("command", response.status, body, retryAfterTime(response.headers.get("retry-after")));
	return result;
}

/** Invalidate the same domains on acknowledgement and ambiguity; never rewrite a prepared intent. */
export function conversationCommandInvalidations(
	prepared: PreparedConversationCommand,
	outcome: CommandResultDTO | ConversationTransportFailure | import("./pendingSendReceiptClient").PendingSendReceipt,
): ReadInvalidation[] {
	const wire = wires.get(prepared);
	if (!wire) return [];
	const sessionId = prepared.sessionId;
	const result: ReadInvalidation[] = [
		{ queryKey: ["read", sessionId, "session"], exact: true },
		{ queryKey: ["read", sessionId, "tree"], exact: true },
		{ queryKey: ["read", sessionId, "element"], exact: false },
		{ queryKey: ["read", sessionId, "queue"], exact: false },
		{ queryKey: ["read", sessionId, "steers"], exact: false },
	];
	const conversation =
		wire.conversationId ??
		(wire.queueScope?.startsWith("conversation:")
			? wire.queueScope.slice(13)
			: undefined);
	result.push({
		queryKey: conversation
			? ["read", sessionId, "conversation", conversation]
			: ["read", sessionId, "conversation"],
		exact: false,
	});
	if (
		!conversation ||
		prepared.intent === "interrupt" ||
		prepared.intent === "session_control" ||
		prepared.intent === "run_now"
	)
		result.push({ queryKey: ["read", sessionId, "flow-run"], exact: false });
	const commandId =
		"commandId" in outcome
			? outcome.commandId
			: "command_id" in outcome
				? outcome.command_id
				: "existing_command_id" in outcome
					? outcome.existing_command_id
					: "current_ref" in outcome && outcome.current_ref.kind === "command"
						? outcome.current_ref.command_id
						: undefined;
	for (const id of new Set(
		[wire.commandId, commandId].filter((v): v is string => Boolean(v)),
	))
		result.push({ queryKey: ["read", sessionId, "command", id], exact: false });
	result.push({ queryKey: ["read", sessionId, "message"], exact: false });
	return result;
}

export type InterruptCleanupRetryInput = Readonly<{
	sessionId: string;
	commandId: string;
	requestedBy: CommandRequestedBy;
}>;

/** Resume a durable admitted Command after reload, without reproducing its input. */
export async function retryInterruptCleanup(
	input: InterruptCleanupRetryInput,
	options: { signal?: AbortSignal } = {},
): Promise<CommandResultDTO> {
	let snapshot: InterruptCleanupRetryInput;
	try {
		snapshot = z
			.object({
				sessionId: idSchema,
				commandId: idSchema,
				requestedBy: requesterSchema,
			})
			.strict()
			.parse(ownData(input));
	} catch {
		throw failure("command", "rejected", "input_invalid", "none");
	}
	const { response, body } = await requestJson(
		`/sessions/${enc(snapshot.sessionId)}/commands/${enc(snapshot.commandId)}/cleanup-retry`,
		"command",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ requested_by: snapshot.requestedBy }),
		},
		options,
	);
	return parseCommandResponse(
		snapshot.sessionId,
		response,
		body,
		snapshot.commandId,
	);
}

export function cleanupRetryInvalidations(
	input: Pick<InterruptCleanupRetryInput, "sessionId" | "commandId">,
): ReadInvalidation[] {
	const { sessionId, commandId } = input;
	return [
		{ queryKey: ["read", sessionId, "command", commandId], exact: false },
		{ queryKey: ["read", sessionId, "session"], exact: true },
		{ queryKey: ["read", sessionId, "tree"], exact: true },
		...[
			"conversation",
			"queue",
			"steers",
			"message",
			"element",
			"flow-run",
		].map((family) => ({
			queryKey: ["read", sessionId, family],
			exact: false,
		})),
	];
}
