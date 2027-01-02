import { crossOriginMutationError, decodeInputFilename, imageUploadError, inputUploadRoute } from "./inputUploadRoutes";
import { handleWorkspaceDictationRoute } from "./dictationRoutes";
import type { DictationService } from "../dictation/dictationService";
import { createHash } from "node:crypto";
import { methodNotAllowedWithAllowHeader } from "./errorResponses";
import { type IncomingMessage } from "node:http";
import { ConversationInputError, commandResultDTOSchema, conversationInputText, idSchema } from "../../core";
import { deleteWorkspaceArtifactsBatch, inspectWorkspaceStorage, deleteSessionArtifactFile, isNormalizedArtifactId, type SessionDbHandle, type ArtifactTarget } from "../../storage";
import { type deletePersistedSession, DURABLE_SESSION_ID_PATTERN, type createDraftSessionAdmission, type createWorkspaceSessionCatalog, lookupSessionDbRef, resolveSessionDbRef } from "../../storage";
import { type ModelSelectionDTO } from "../settings/modelSelectionContracts";
import { type WorkspaceSetupSummaryDTO } from "../setup/setupContracts";
import { withConversationModelSelection } from "../settings/modelSelection";
import { saveConversationModelSelection } from "../settings/modelSelectionCommands";
import { APP_SERVER_HTTP_READ_ROUTE_CATALOG, matchAppServerHttpRouteCatalog } from "./publicRouteCatalog";
import { commandDetailDTO } from "../runtime/commandPages";
import { parseCaptainUserMessageRouteBody } from "./routeBodyParsers";
import { WorkspaceTeammateServiceError, type createWorkspaceTeammateService } from "../settings/workspaceTeammateService";
import { jsonResponse } from "./jsonResponse";
import { parseAppHttpRouteRequest } from "./routeUtils";
import { readNodeRequestBody } from "./server";
import { type AppHttpJsonResponse } from "./types";

export function createWorkspaceRouteHandler(input: {
	getOpenDb?: (id: string) => SessionDbHandle | undefined;
	deleteSession(sessionId: string): Promise<ReturnType<typeof deletePersistedSession>>;
	allowDrafts: boolean;
	initialDraftSessionId?: string;
	captainModelSelection(): ModelSelectionDTO;
	setupSummary?(): Promise<WorkspaceSetupSummaryDTO>;
	dictationService?: DictationService;
	projectRoot?: string;
	catalog: ReturnType<typeof createWorkspaceSessionCatalog>;
	admission: ReturnType<typeof createDraftSessionAdmission>;
	teammates: ReturnType<typeof createWorkspaceTeammateService>;
	/** Starts background work only after normalized admission/publication. */
	/** `title` is present when this input created the Session: its first text and the fallback title it holds. */
	startSession(sessionId: string, commandId: string, title?: { input: string; initial: string }): void;
	onRenamed?(sessionId: string): void;
	now?: () => string;
}) {
	function remove(item: ArtifactTarget) {
		if (!input.projectRoot) return { status: "not_found" as const };
		try {
			const result = deleteSessionArtifactFile({ ...item, project_root: input.projectRoot, getOpenDb: input.getOpenDb });
			return result.status === "in_use" ? { ...result, code: "artifact_in_use", message: result.reason } : result;
		} catch {
			return { status: "error" as const, code: "artifact_delete_failed", message: "Could not delete this file." };
		}
	}
	return async (
		request: IncomingMessage,
		signal?: AbortSignal,
	): Promise<AppHttpJsonResponse | undefined> => {
		const route = parseAppHttpRouteRequest({
			method: request.method ?? "GET",
			path: request.url ?? "/",
		});
		const s = route.segments;
		if ((s[0] === "workspace" || s[0] === "sessions") && route.method !== "GET" && route.method !== "HEAD") {
			const csrf = crossOriginMutationError(request);
			if (csrf) return csrf;
		}
		if (s[0] === "workspace" && s[1] === "dictation") {
			return handleWorkspaceDictationRoute(
				input.dictationService,
				request,
				route,
				signal,
			);
		}
		if (s.length === 1 && s[0] === "workspace") {
			if (route.method !== "GET") return methodNotAllowedWithAllowHeader("GET");
			const setup = input.setupSummary ? await input.setupSummary() : undefined;
			return jsonResponse(200, {
				status: "ok",
				...(input.projectRoot ? {
					workspace_root: input.projectRoot,
					workspace_scope: createHash("sha256").update(input.projectRoot).digest("hex"),
				} : {}),
				captain_model_selection: input.captainModelSelection(),
				...(setup ? { setup } : {}),
				...(input.initialDraftSessionId &&
					input.catalog.read(input.initialDraftSessionId, () => true) ===
					undefined
					? { initial_draft_session_id: input.initialDraftSessionId }
					: {}),
			});
		}
		if (s[0] === "workspace" && s[1] === "storage" && (s.length === 2 || (s.length === 3 && s[2] === "delete"))) {
			if (route.query.size) return invalid("Storage routes do not accept query fields.");
			const method = s.length === 2 ? "GET" : "POST";
			if (route.method !== method) return methodNotAllowedWithAllowHeader(method);
			if (method === "GET") {
				if (!input.projectRoot) return jsonResponse(404, { status: "not_found" });
				return jsonResponse(200, { status: "ok", ...inspectWorkspaceStorage({
					project_root: input.projectRoot, getOpenDb: input.getOpenDb,
				}) });
			}
			const body = await readJsonBody(request);
			if (body.error) return body.error;
			if (!isObject(body.value) || Object.keys(body.value).length !== 1 || !Array.isArray(body.value.items)
				|| !body.value.items.length || body.value.items.length > 500 || !body.value.items.every(validTarget))
				return invalid("Provide 1–500 session and artifact IDs.");
			if (!input.projectRoot) return jsonResponse(404, { status: "not_found" });
			return jsonResponse(200, { status: "ok", ...deleteWorkspaceArtifactsBatch({
				project_root: input.projectRoot, getOpenDb: input.getOpenDb,
			}, body.value.items) });
		}
		if (s[0] === "workspace" && s[1] === "teammates") {
			if (route.query.size)
				return invalid(
					"Workspace Teammate routes do not accept query fields.",
				);
			try {
				if (s.length === 2 && route.method === "GET")
					return jsonResponse(200, await input.teammates.list());
				if (s.length === 3 && s[2] !== "refresh" && route.method === "GET") {
					const value = await input.teammates.read(s[2]);
					return jsonResponse(value.status === "not_found" ? 404 : 200, value);
				}
				const operation =
					s.length === 2 && route.method === "POST"
						? "create"
						: s.length === 3 && s[2] === "refresh" && route.method === "POST"
							? "refresh"
							: s.length === 3 && s[2] !== "refresh" && route.method === "PATCH"
								? "update"
								: s.length === 3 &&
									s[2] !== "refresh" &&
									route.method === "DELETE"
									? "delete"
									: undefined;
				if (!operation)
					return methodNotAllowedWithAllowHeader(
						s.length === 2
							? "GET, POST"
							: s[2] === "refresh"
								? "POST"
								: "GET, PATCH, DELETE",
					);
				const body = await readJsonBody(request);
				if (body.error) return body.error;
				return jsonResponse(
					200,
					await input.teammates.mutate({
						operation,
						teammateId:
							s.length === 3 && operation !== "refresh" ? s[2] : undefined,
						body: body.value,
					}),
				);
			} catch (error) {
				if (!(error instanceof WorkspaceTeammateServiceError)) throw error;
				return jsonResponse(error.statusCode, {
					status: "failed",
					error: { code: error.code, message: error.message },
				});
			}
		}
		if (s[0] !== "sessions") return undefined;
		if (s.length === 1) {
			if (route.method !== "GET")
				return input.allowDrafts ? methodNotAllowedWithAllowHeader("GET") : undefined; // Only explicit eager embedding exposes session.create.
			return jsonResponse(200, {
				status: "ok",
				sessions: await input.catalog.list(),
			});
		}
		const sessionId = s[1];
		if (
			!sessionId ||
			sessionId.length > 256 ||
			!DURABLE_SESSION_ID_PATTERN.test(sessionId)
		)
			return jsonResponse(404, { status: "not_found", session_id: sessionId });
		if (s.length === 4 && s[2] === "artifacts" && route.method === "DELETE") {
			const body = await readJsonBody(request, true);
			if (body.error) return body.error;
			const item = { session_id: sessionId, artifact_id: s[3] };
			if (route.query.size || !isObject(body.value) || Object.keys(body.value).length || !validTarget(item))
				return invalid("Artifact deletion requires a valid ID and no parameters.");
			const result = remove(item);
			return jsonResponse(({ ok: 200, not_found: 404, in_use: 409, error: 500 })[result.status], result);
		}
		if (s.length === 2 && route.method === "DELETE") {
			const body = await readJsonBody(request, true);
			if (body.error) return body.error;
			if (route.query.size || !isObject(body.value) || Object.keys(body.value).length)
				return invalid("Session deletion accepts no parameters.");
			const result = await input.deleteSession(sessionId);
			if (result.status === "session_in_use") return jsonResponse(409, {
				status: "error", code: "session_in_use", session_id: sessionId,
				message: "This session is in use. Close it in the other host or wait for deletion to finish, then retry.",
			});
			return jsonResponse(result.status === "ok" ? 200 : 404, result);
		}
		if (s.length === 3 && s[2] === "rename") {
			if (route.method !== "POST") return methodNotAllowedWithAllowHeader("POST");
			const body = await readJsonBody(request);
			if (body.error) return body.error;
			if (
				route.query.size ||
				!isObject(body.value) ||
				Object.keys(body.value).length !== 1 ||
				typeof body.value.title !== "string" ||
				!body.value.title.trim() ||
				body.value.title.trim().length > 200
			)
				return invalid("A title of 1–200 characters is required.");
			const renamed = await input.catalog.rename(
				sessionId,
				body.value.title.trim(),
			);
			if (!renamed)
				return jsonResponse(404, {
					status: "not_found",
					session_id: sessionId,
				});
			input.onRenamed?.(sessionId);
			return jsonResponse(200, {
				status: "ok",
				session_id: sessionId,
				title: renamed.title,
			});
		}
		// A reserved Captain preference is Workspace configuration, not Session admission.
		if (input.allowDrafts && input.projectRoot && matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_READ_ROUTE_CATALOG, s).some(({ descriptor }) => descriptor.route === "conversation_model_selection")
			&& input.catalog.read(sessionId, () => true) === undefined) {
			if (s[3] !== "conversation_captain") return jsonResponse(404, { status: "not_found", code: "conversation_not_found" });
			if (route.method !== "GET" && route.method !== "PATCH") return methodNotAllowedWithAllowHeader("GET, PATCH");
			if (route.query.size) return invalid("Model selection does not accept query fields.");
			const target = { project_root: input.projectRoot, session_id: sessionId };
			const dbPath = (route.method === "GET" ? lookupSessionDbRef(target) : resolveSessionDbRef(target))?.db_path;
			const selection = withConversationModelSelection(dbPath, sessionId, "conversation_captain", input.captainModelSelection());
			if (!dbPath || route.method === "GET") return jsonResponse(200, { status: "ok", model_selection: selection });
			const body = await readJsonBody(request);
			if (body.error) return body.error;
			return saveConversationModelSelection({ dbPath, selection, body: body.value });
		}
		// Explicit eager hosts retain the existing Session routes. Ordinary workspace
		// hosts use these same wire coordinates before a Session database exists.
		if (!input.allowDrafts) return undefined;
		if (s[2] === "input-uploads" || (s[2] === "input-images" && s.length === 4)) return inputUploadRoute(request, sessionId, () => input.admission.uploadOwner(sessionId));
		if (s.length === 3 && s[2] === "input-images") {
			if (route.method !== "POST") return methodNotAllowedWithAllowHeader("POST");
			if (route.query.size)
				return invalid("Image uploads do not accept query fields.");
			try {
				const contentLength = request.headers["content-length"];
				const filename = header(request, "x-input-filename");
				const staged = await input.admission.stageImage(sessionId, request, {
					cancelToken: header(request, "x-input-cancel-token"),
					filename: decodeInputFilename(filename),
					contentType: header(request, "content-type"),
					...(contentLength === undefined
						? {}
						: {
							contentLength:
								typeof contentLength === "string" &&
									/^\d+$/.test(contentLength)
									? Number(contentLength)
									: Number.NaN,
						}),
				});
				return jsonResponse(201, {
					status: "staged",
					session_id: sessionId,
					...staged,
				});
			} catch (error) {
				if (!(error instanceof ConversationInputError)) throw error;
				return imageUploadError(error);
			}
		}
		if (
			(s.length === 5 || (s.length === 6 && s[5] === "cancel")) &&
			s[2] === "commands" &&
			s[3] === "by-client"
		) {
			const cancel = s.length === 6;
			if (route.method !== (cancel ? "POST" : "GET"))
				return methodNotAllowedWithAllowHeader(cancel ? "POST" : "GET");
			let conversationId = route.query.get("conversation_id");
			if (cancel) {
				const body = await readJsonBody(request);
				if (body.error) return body.error;
				if (
					route.query.size ||
					!isObject(body.value) ||
					Object.keys(body.value).length !== 1 ||
					typeof body.value.conversation_id !== "string"
				)
					return invalid("An exact conversation_id is required.");
				conversationId = body.value.conversation_id;
			} else if (route.query.size !== 1)
				return invalid("An exact conversation_id is required.");
			if (
				!conversationId ||
				!idSchema.safeParse(conversationId).success ||
				!s[4]?.trim() ||
				s[4].length > 2048
			)
				return invalid("Exact input identities are required.");
			const receipt = await input.admission.delivery(
				sessionId,
				conversationId,
				s[4],
				{ cancel },
			);
			if (receipt.state.status === "found") {
				if (!receipt.command_facts)
					throw new Error("Accepted input receipt is unavailable.");
				return jsonResponse(200, {
					status: cancel ? "accepted" : "found",
					command: commandDetailDTO({ sessionId }, receipt.command_facts),
				});
			}
			if (receipt.state.status === "conflict")
				return jsonResponse(409, {
					status: "error",
					code: "input_delivery_identity_conflict",
					message: "This input identity belongs to another request.",
				});
			if (receipt.state.status === "conversation_not_found")
				return jsonResponse(404, {
					status: "not_found",
					session_id: sessionId,
					conversation_id: conversationId,
				});
			return jsonResponse(200, {
				...receipt.state,
				client_command_id: s[4],
				conversation_id: conversationId,
			});
		}
		if (s.length !== 3 || s[2] !== "captain-turns") return undefined;
		if (route.method !== "POST") return methodNotAllowedWithAllowHeader("POST");
		if (route.query.size)
			return invalid("Captain Send does not accept query fields.");
		const body = await readJsonBody(request);
		if (body.error) return body.error;
		const parsed = parseCaptainUserMessageRouteBody({ sessionId }, body.value);
		if (parsed.status === "invalid_request") return jsonResponse(400, parsed);
		if (
			parsed.conversationId !== "conversation_captain" ||
			parsed.requestedBy.actorId !== "actor_captain" ||
			parsed.requestedBy.conversationId !== "conversation_captain"
		)
			return invalid("Send requires the Workspace Captain conversation.");
		const requestedTurnId = parsed.requestedBy.turnId;
		if (
			requestedTurnId &&
			!input.catalog.read(sessionId, (tx) =>
				tx.sqlite
					.prepare(
						"SELECT 1 FROM turns WHERE turn_id = ? AND conversation_id = ?",
					)
					.get(requestedTurnId, "conversation_captain"),
			)
		)
			return invalid(
				"The requesting Turn does not belong to this Captain conversation.",
			);
		const content = parsed.inputContent ?? {
			parts: [{ type: "text" as const, text: parsed.messageText }],
		};
		const admitted = await input.admission.submit({
			session_id: sessionId,
			request: {
				command_type: "captain.send_message",
				client_command_id: parsed.clientCommandId,
				...(parsed.captainPendingTurn ? {captain_pending_turn: parsed.captainPendingTurn} : {}),
				conversation_id: parsed.conversationId,
				input: { text: parsed.messageText },
				now: input.now?.(),
			},
			content,
		});
		const result = admitted.result;
		if (result.kind === "rejected")
			return jsonResponse(400, {
				status: "invalid_request",
				code: result.code,
				message: result.message,
			});
		if (result.kind === "conflict")
			return jsonResponse(409, {
				status: "conflict",
				code: "input_identity_conflict",
				message: "This input identity was already used with different content.",
			});
		const firstText = conversationInputText(content.parts).trim();
		input.startSession(
			sessionId,
			result.command.command_id,
			admitted.initial_title !== undefined && firstText
				? { input: firstText, initial: admitted.initial_title }
				: undefined,
		);
		return jsonResponse(
			200,
			commandResultDTOSchema.parse({
				status: "accepted",
				command_id: result.command.command_id,
				command_type: "captain_turn.submit",
				target_ref: {
					kind: "conversation",
					session_id: sessionId,
					conversation_id: "conversation_captain",
				},
				read_model_hint: {
					kind: "conversation_page",
					session_id: sessionId,
					conversation_id: "conversation_captain",
				},
			}),
		);
	};
}

async function readJsonBody(
	request: IncomingMessage,
	allowEmpty = false,
): Promise<{ value?: unknown; error?: AppHttpJsonResponse }> {
	const body = await readNodeRequestBody(request, 1024 * 1024);
	if (typeof body !== "string") return { error: body };
	try {
		return { value: allowEmpty && !body ? {} : JSON.parse(body) };
	} catch {
		return { error: invalid("Request body must be valid JSON.") };
	}
}
function validTarget(value: unknown): value is ArtifactTarget {
	return isObject(value) && Object.keys(value).length === 2 && typeof value.session_id === "string"
		&& value.session_id.length <= 256 && DURABLE_SESSION_ID_PATTERN.test(value.session_id)
		&& typeof value.artifact_id === "string" && isNormalizedArtifactId(value.artifact_id);
}
function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function header(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return typeof value === "string" ? value : undefined;
}
function invalid(message: string): AppHttpJsonResponse {
	return jsonResponse(400, {
		status: "invalid_request",
		code: "workspace_request_invalid",
		message,
	});
}
