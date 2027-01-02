import { decodeInputFilename, imageUploadError, inputUploadRoute } from "./inputUploadRoutes";
import { routeMethodNotAllowedResponse } from "./errorResponses";
import { SettingsServiceError, type SettingsService } from "../settings/settingsService";
import type { SetupService } from "../setup/setupService";
import { type SettingsRuntimeGate } from "../settings/settingsRuntime";
import { handleSettingsRoute } from "./settingsRoutes";
import { closeSync, createReadStream } from "node:fs";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { type AppServerContext } from "../bootstrap/contextTypes";
import { prepareFlowRunOutputContentResponse, prepareFlowRunNodeResultContentResponse, prepareFlowRunVariableContentResponse } from "../flowRuns/flowOutputContent";
import { downloadAttachments } from "./attachmentArchiveDownload";
import { prepareArtifactContentResponseAsync } from "./artifactContentResponse";
import { jsonResponse } from "./jsonResponse";
import { type AppServerHttpMutationRouteFacades, createAppServerHttpMutationRouter, getAppServerHttpMutationAllowedMethods } from "./mutationRouter";
import {
	APP_SERVER_HTTP_SSE_ROUTE_CATALOG,
	APP_SERVER_HTTP_BINARY_ROUTE_CATALOG,
	APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG,
	matchAppServerHttpRoutePattern,
	type AppServerHttpRouteDescriptor,
	type AppServerHttpRouteParams,
	matchAppServerHttpRouteCatalog,
} from "./publicRouteCatalog";
import {
	type AppServerReadRouteFacades,
	createAppServerHttpReadRouter,
	isAppServerHttpReadPath,
	strictOptionalIntegerQuery,
} from "./readRouter";
import { appHttpMethodNotAllowedResponse, appHttpRouteNotFoundResponse, parseAppHttpRouteRequest } from "./routeUtils";
import {
	type SessionLiveSseRouteParams,
	type SessionLiveSseRouteResponse,
	type ShellLiveOutputSseRouteResponse,
	type SseStringFrameStream,
	getSessionLiveSseRoute,
	getShellLiveOutputSseRoute,
} from "./sse";
import { appServerPublicSafeHttpMessage, appServerSessionSchemaRejection } from "./publicSafeError";
import { type RemoteAuthGate } from "./remoteAuth";
import { type AppHttpJsonResponse } from "./types";
import { type ReplayAppServerRequestWorkTracker } from "./replayRequestWork";
import { ConversationInputError } from "../../core";
import { stageInputImageUpload } from "../../storage";


export async function postInputImageUpload(
	context: AppServerContext,
	sessionId: string,
	body: AsyncIterable<Uint8Array>,
	headers: { cancelToken?: string; filename?: string; contentType?: string; contentLength?: string } = {},
): Promise<AppHttpJsonResponse> {
	if (
		sessionId !== context.sessionId ||
		sessionId !== context.db.session.session_id
	)
		return jsonResponse(404, { status: "not_found", session_id: sessionId });
	try {
		const upload = await stageInputImageUpload(context.db, body, {
			cancelToken: headers.cancelToken,
			contentType: headers.contentType,
			filename: decodeInputFilename(headers.filename),
			...(headers.contentLength === undefined
				? {}
				: {
						contentLength: /^\d+$/.test(headers.contentLength)
							? Number(headers.contentLength)
							: Number.NaN,
					}),
		});
		return jsonResponse(201, {
			status: "staged",
			session_id: sessionId,
			...upload,
		});
	} catch (error) {
		if (error instanceof ConversationInputError) return imageUploadError(error);
		return jsonResponse(400, {
			status: "invalid_request",
			code: "INPUT_UPLOAD_FAILED",
			message: "Image upload did not complete. Select the image again.",
		});
	}
}

const SESSION_PREFIX = ["sessions", { param: "sessionId" }] as const;
const SETTINGS_PREFIX = ["settings"] as const;

export type AppServerNodeHttpServerInput = {
	/** Optional remote authentication gate enforced before all API/file/Session routes. */
	remoteAuth?: RemoteAuthGate;
	/** Optional static WebUI handler (single-port production mode). */
	staticWebRoute?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
	/** Workspace routes run before resolving a real Session runtime. */
	workspaceRoute?: (request: IncomingMessage, signal?: AbortSignal) => Promise<AppHttpJsonResponse | undefined>;
	/** Read-only workspace file streaming route (runs before resolving a Session runtime). */
	workspaceFileRoute?: (request: IncomingMessage, response: ServerResponse) => Promise<boolean>;
	settingsService?: SettingsService;
	setupService?: SetupService;
	settingsRuntimeGate?: SettingsRuntimeGate;
	readFacades?: Partial<AppServerReadRouteFacades>;
	mutationFacades?: AppServerHttpMutationRouteFacades;
	resolveContext?: AppServerHttpContextResolver;
	beginSessionRequest?(id: string): {
		live(close: () => void): void;
		end(): void;
	};
	liveRoute?: Pick<
		SessionLiveSseRouteParams,
		"queueLimit" | "contentDeltaMaxBufferedChars"
	>;
	maxBodyBytes?: number;
	/** Replay-only command cancellation; ordinary AppServer requests omit it. */
	replayCancellationSignal?: AbortSignal;
	/** Replay-only injected work tracker used by the listener close path. */
	replayRequestWorkTracker?: ReplayAppServerRequestWorkTracker;
};

export type AppServerHttpContextResolver = (input: {
	method: string;
	path: string;
	segments: readonly string[];
}) => AppServerContext | undefined | Promise<AppServerContext | undefined>;

export function createAppServerHttpHandler(
	context: AppServerContext | undefined,
	input: AppServerNodeHttpServerInput = {},
): (request: IncomingMessage, response: ServerResponse) => void {
	return createInternalAppServerHttpHandler(context, input);
}

export function createInternalAppServerHttpHandler(
	context: AppServerContext | undefined,
	input: AppServerNodeHttpServerInput,
	activeSseStreams?: Set<SseStringFrameStream>,
): (request: IncomingMessage, response: ServerResponse) => void {
	return (request, response) => {
		let cancelLiveStream: (() => void) | undefined;
		const cancel = () => {
			if (cancelLiveStream) {
				cancelLiveStream();
				return;
			}
			if (!request.destroyed) request.destroy();
			if (!response.destroyed) response.destroy();
		};
		const signal = input.replayCancellationSignal;
		if (signal?.aborted) {
			cancel();
			return;
		}
		signal?.addEventListener("abort", cancel, { once: true });
		let admitted = true;
		const dispatch = () => handleAppServerNodeHttpRequest(context, request, response, {
			...input,
			activeSseStreams,
			onLiveStreamReady: (close) => {
				cancelLiveStream = close;
			},
		});
		// Admit Replay work before resolving its Session: a rejected late request
		// must not reopen a closed runtime and trigger startup recovery.
		const work = input.replayRequestWorkTracker || signal
			? Promise.resolve().then(() => {
				if (!admitted || signal?.aborted) return;
				return dispatch();
			})
			: dispatch();
		const task = work.catch((error: unknown) => {
			if (response.destroyed) return;
			if (response.headersSent) {
				response.destroy(error instanceof Error ? error : undefined);
				return;
			}
			const rejection = appServerSessionSchemaRejection(error);
			if (rejection !== undefined) {
				writeJsonNodeResponse(response, jsonResponse(409, { status: "error", code: "session_schema_rejected", message: rejection }));
				return;
			}
			writeJsonNodeResponse(
				response,
				jsonResponse(500, {
					status: "error",
					code: "internal_server_error",
					message:
						appServerPublicSafeHttpMessage(error) ??
						"AppServer HTTP request failed.",
				}),
			);
		});
		try {
			input.replayRequestWorkTracker?.track(task, cancel);
		} catch {
			admitted = false;
			cancel();
		}
		void task.finally(() => signal?.removeEventListener("abort", cancel));
	};
}

export async function handleAppServerNodeHttpRequest(
	context: AppServerContext | undefined,
	request: IncomingMessage,
	response: ServerResponse,
	input: InternalAppServerNodeHttpServerInput = {},
): Promise<void> {
	if (input.remoteAuth && await input.remoteAuth.handle(request, response)) {
		return;
	}
	if (input.staticWebRoute && await input.staticWebRoute(request, response)) {
		return;
	}
	// File transfers use only the workspace root and must not hold a Session runtime admission.
	if (/^\/workspace\/(?:files|explorer)(?:[/?#]|$)/.test(request.url ?? "")) {
		if (input.settingsRuntimeGate?.isClosing()) {
			writeJsonNodeResponse(response, jsonResponse(503, { status: "error", message: "The host is closing." }));
		} else if (!await input.workspaceFileRoute?.(request, response)) {
			writeJsonNodeResponse(response, jsonResponse(404, { status: "not_found", message: "Workspace file route not found." }));
		}
		return;
	}
	const parsed = parseAppHttpRouteRequest({ method: request.method ?? "GET", path: request.url ?? "/" });
	if (matchAppServerHttpRoutePattern(SETTINGS_PREFIX, parsed.segments, true) || !input.settingsRuntimeGate) {
		return handleAdmittedAppServerNodeHttpRequest(context, request, response, input);
	}
	let release: (() => void) | undefined;
	let sessionRequest: ReturnType<NonNullable<AppServerNodeHttpServerInput["beginSessionRequest"]>> | undefined;
	try {
		release = input.settingsRuntimeGate.beginRequest();
		const [root, id] = parsed.segments;
		if (root === "sessions" && id && !(parsed.method === "DELETE" && parsed.segments.length === 2))
			sessionRequest = input.beginSessionRequest?.(id);
		await handleAdmittedAppServerNodeHttpRequest(context, request, response, {
			...input,
			onLiveStreamReady(close) { sessionRequest?.live(close); release?.(); input.onLiveStreamReady?.(close); },
		});
	} catch (error) {
		if (!(error instanceof SettingsServiceError)) throw error;
		writeJsonNodeResponse(response, jsonResponse(error.statusCode, { status: "error", message: error.message }));
	} finally { sessionRequest?.end(); release?.(); }
}

async function handleAdmittedAppServerNodeHttpRequest(
	context: AppServerContext | undefined,
	request: IncomingMessage,
	response: ServerResponse,
	input: InternalAppServerNodeHttpServerInput,
): Promise<void> {
	const path = request.url ?? "/";
	const method = request.method ?? "GET";
	const parsed = parseAppHttpRouteRequest({ method, path });
	if (matchAppServerHttpRoutePattern(SETTINGS_PREFIX, parsed.segments, true)) {
		writeJsonNodeResponse(response, await handleSettingsRoute(input.settingsService, request, parsed.segments, input.setupService));
		return;
	}
	if (input.workspaceRoute) {
		const workspaceAbort = new AbortController();
		const onResponseClose = () => {
			if (!response.writableEnded) workspaceAbort.abort();
		};
		if (typeof response.on === "function") {
			response.on("close", onResponseClose);
		}
		let workspaceResponse: AppHttpJsonResponse | undefined;
		try {
			workspaceResponse = await input.workspaceRoute(request, workspaceAbort.signal);
		} finally {
			if (typeof response.off === "function") {
				response.off("close", onResponseClose);
			}
		}
		if (workspaceResponse) {
			writeJsonNodeResponse(response, workspaceResponse);
			return;
		}
	}
	const routedContext = input.resolveContext
		? await input.resolveContext({
			method: parsed.method,
			path: parsed.path,
			segments: parsed.segments,
		})
		: context;

	const session = matchAppServerHttpRoutePattern(SESSION_PREFIX, parsed.segments, true);
	if (!routedContext) {
		writeJsonNodeResponse(response, jsonResponse(404, { status: "not_found", ...(session ? { session_id: session.sessionId } : {}) }));
		return;
	}

	const transportRequest = { request, response, parsed, input };
	const [binary] = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_BINARY_ROUTE_CATALOG, parsed.segments);
	if (binary) {
		if (!binary.descriptor.methods.some(method => method === parsed.method)) {
			writeJsonNodeResponse(response, routeMethodNotAllowedResponse(binary.descriptor, parsed));
			return;
		}
		const handler = binaryHandlers[binary.descriptor.route] as TransportHandler<AppServerHttpRouteParams<typeof binary.descriptor>>;
		await handler(routedContext, binary.params, transportRequest);
		return;
	}
	const [live] = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_SSE_ROUTE_CATALOG, parsed.segments);
	if (live) {
		if (!live.descriptor.methods.some(method => method === parsed.method)) {
			writeJsonNodeResponse(response, routeMethodNotAllowedResponse(live.descriptor, parsed));
			return;
		}
		const handler = sseHandlers[live.descriptor.route] as TransportHandler<AppServerHttpRouteParams<typeof live.descriptor>>;
		await handler(routedContext, live.params, transportRequest);
		return;
	}

	// Shared paths such as archived-items dispatch GET before the mutation method check.
	const readPath = isAppServerHttpReadPath(parsed.segments);
	if (parsed.method === "GET" && readPath) {
		const router = createAppServerHttpReadRouter(routedContext, {
			facades: input.readFacades,
		});
		writeJsonNodeResponse(
			response,
			await router.handle({
				method: parsed.method,
				path,
			}),
		);
		return;
	}

	const mutationAllowedMethods = getAppServerHttpMutationAllowedMethods(
		parsed.segments,
	);
	if (mutationAllowedMethods) {
		if (!mutationAllowedMethods.includes(parsed.method)) {
			writeJsonNodeResponse(
				response,
				appHttpMethodNotAllowedResponse({
					scope: "mutation",
					method: parsed.method,
					path: parsed.path,
					allowedMethods: readPath
						? mergeAllowedMethods(["GET"], mutationAllowedMethods)
						: mutationAllowedMethods,
				}),
			);
			return;
		}

		const router = createAppServerHttpMutationRouter(routedContext, {
			facades: input.mutationFacades,
		});
		if (isWrongSessionScopedRoute(routedContext, parsed.segments)) {
			writeJsonNodeResponse(
				response,
				await router.handle({
					method: parsed.method,
					path,
				}),
			);
			return;
		}

		const mutation = matchAppServerHttpRouteCatalog(APP_SERVER_HTTP_MUTATION_ROUTE_CATALOG, parsed.segments)
			.find(({ descriptor }) => descriptor.methods.some(method => method === parsed.method))!;
		const body = await readNodeRequestBody(
			request,
			input.maxBodyBytes ?? mutation.descriptor.maxBodyBytes,
		);
		if (typeof body !== "string") {
			writeJsonNodeResponse(response, body);
			return;
		}

		writeJsonNodeResponse(
			response,
			await router.handle({
				method: parsed.method,
				path,
				body,
			}),
		);
		return;
	}

	if (readPath) {
		const router = createAppServerHttpReadRouter(routedContext, {
			facades: input.readFacades,
		});
		writeJsonNodeResponse(
			response,
			await router.handle({
				method: parsed.method,
				path,
			}),
		);
		return;
	}

	writeJsonNodeResponse(
		response,
		appHttpRouteNotFoundResponse({
			scope: "transport",
			method: parsed.method,
			path: parsed.path,
		}),
	);
}

function mergeAllowedMethods(
	...groups: readonly (readonly string[])[]
): string[] {
	return [...new Set(groups.flat())];
}

function isWrongSessionScopedRoute(context: AppServerContext, segments: readonly string[]): boolean {
	const session = matchAppServerHttpRoutePattern(SESSION_PREFIX, segments, true);
	return session !== null && session.sessionId !== context.sessionId;
}

export function waitForSseDrainOrClose(
	request: Pick<IncomingMessage, "destroyed" | "on" | "off">,
	response: Pick<ServerResponse, "destroyed" | "writableEnded" | "on" | "off">,
): Promise<boolean> {
	if (request.destroyed || response.destroyed || response.writableEnded) {
		return Promise.resolve(false);
	}
	return new Promise<boolean>((resolve) => {
		const cleanup = () => {
			response.off("drain", onDrain);
			response.off("close", onClose);
			response.off("error", onClose);
			request.off("aborted", onClose);
			request.off("close", onClose);
		};
		const onDrain = () => {
			cleanup();
			resolve(true);
		};
		const onClose = () => {
			cleanup();
			resolve(false);
		};
		response.on("drain", onDrain);
		response.on("close", onClose);
		response.on("error", onClose);
		request.on("aborted", onClose);
		request.on("close", onClose);
	});
}

async function writeLiveSseResponse(
	request: IncomingMessage,
	response: ServerResponse,
	route: SessionLiveSseRouteResponse | ShellLiveOutputSseRouteResponse,
	activeSseStreams?: Set<SseStringFrameStream>,
	onLiveStreamReady?: (close: () => void) => void,
	remoteAuth?: RemoteAuthGate,
): Promise<void> {
	const body = route.body;
	if (typeof body === "string") {
		writeJsonNodeResponse(response, {
			statusCode: route.statusCode,
			headers: {
				...route.headers,
				"content-type": "application/json",
			},
			body,
		});
		return;
	}

	response.writeHead(route.statusCode, route.headers);
	response.flushHeaders();
	activeSseStreams?.add(body);
	const untrackAuthStream = remoteAuth?.trackLiveStream(request, body);
	// A reset can strand a proxy's downstream SSE response. End established
	// streams cleanly so EventSource receives EOF and reconnects after restart.
	onLiveStreamReady?.(() => body.close());
	const close = () => body.close();
	request.on("aborted", close);
	request.on("close", close);
	response.on("close", close);
	try {
		for await (const frame of body) {
			if (request.destroyed || response.destroyed) break;
			if (!response.write(frame)) {
				if (!(await waitForSseDrainOrClose(request, response))) break;
			}
		}
	} finally {
		request.off("aborted", close);
		request.off("close", close);
		response.off("close", close);
		untrackAuthStream?.();
		activeSseStreams?.delete(body);
		body.close();
		if (!response.destroyed) response.end();
	}
}

function writeJsonNodeResponse(
	response: ServerResponse,
	result: AppHttpJsonResponse,
): void {
	response.writeHead(result.statusCode, result.headers);
	response.end(result.body);
}

export async function readNodeRequestBody(
	request: IncomingMessage,
	maxBodyBytes: number,
): Promise<string | AppHttpJsonResponse> {
	const bytes = await readNodeRequestBytes(request, maxBodyBytes);
	return Buffer.isBuffer(bytes) ? bytes.toString("utf8") : bytes;
}

export async function readNodeRequestBytes(
	request: IncomingMessage,
	maxBodyBytes: number,
): Promise<Buffer | AppHttpJsonResponse> {
	const contentLength = parseContentLengthHeader(
		headerValue(request.headers["content-length"]),
	);
	if (contentLength !== undefined && contentLength > maxBodyBytes) {
		return payloadTooLargeResponse(maxBodyBytes);
	}

	const chunks: Buffer[] = [];
	let totalBytes = 0;

	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		totalBytes += buffer.byteLength;
		if (totalBytes > maxBodyBytes) {
			return payloadTooLargeResponse(maxBodyBytes);
		}
		chunks.push(buffer);
	}

	return Buffer.concat(chunks);
}

function payloadTooLargeResponse(maxBodyBytes: number): AppHttpJsonResponse {
	return jsonResponse(413, {
		status: "invalid_request",
		code: "payload_too_large",
		message: `Request body exceeds ${maxBodyBytes} bytes.`,
	});
}

function parseContentLengthHeader(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
	return parsed;
}

type TransportRequest = {
	request: IncomingMessage;
	response: ServerResponse;
	parsed: ReturnType<typeof parseAppHttpRouteRequest>;
	input: InternalAppServerNodeHttpServerInput;
};
type TransportHandler<P> = (context: AppServerContext, params: P, request: TransportRequest) => void | Promise<void>;
type TransportHandlers<C extends readonly AppServerHttpRouteDescriptor[]> = {
	[D in C[number] as D["route"]]: TransportHandler<AppServerHttpRouteParams<D>>;
};

const inputUploadHandler: TransportHandler<{ sessionId: string }> = async (context, _params, { request, response }) => {
	writeJsonNodeResponse(response, await inputUploadRoute(request, context.sessionId, () => context.db));
};

const binaryHandlers = {
	input_image_discard: inputUploadHandler,
	input_upload_init: inputUploadHandler,
	input_upload_part: inputUploadHandler,
	input_upload_complete: inputUploadHandler,
	flow_node_result_content: async (context, params, { response }) => {
		const prepared = await prepareFlowRunNodeResultContentResponse(context, params);
		response.writeHead(prepared.status_code, prepared.headers);
		response.end(prepared.body);
	},
	flow_output_content: async (context, params, { response }) => {
		const prepared = await prepareFlowRunOutputContentResponse(context, params);
		response.writeHead(prepared.status_code, prepared.headers);
		response.end(prepared.body);
	},
	flow_variable_content: async (context, params, { response }) => {
		const prepared = await prepareFlowRunVariableContentResponse(context, params);
		response.writeHead(prepared.status_code, prepared.headers);
		response.end(prepared.body);
	},
	attachment_archive: async (context, params, { response }) => {
		await downloadAttachments(context, params.sessionId, params.itemId, response);
	},
	artifact_content: async (context, params, { request, response, parsed }) => {
		if (params.sessionId !== context.sessionId) {
			writeJsonNodeResponse(response, appHttpRouteNotFoundResponse({ scope: "read", method: parsed.method, path: parsed.path }));
			return;
		}
		const inlineValues = parsed.query.getAll("inline");
		if (inlineValues.length > 1 || (inlineValues.length === 1 && inlineValues[0] !== "1")) {
			writeJsonNodeResponse(
				response,
				jsonResponse(400, {
					status: "invalid_request",
					code: "artifact_inline_query_invalid",
					message: "Query parameter inline must be 1 when provided.",
				}),
			);
			return;
		}
		await writeArtifactContentResponse(
			request,
			response,
			context,
			params.artifactId,
			strictOptionalIntegerQuery(parsed.query, "snapshot_event_seq"),
			inlineValues.length === 1,
		);
	},
	input_image_upload: async (context, params, { request, response }) => {
		writeJsonNodeResponse(response, await postInputImageUpload(context, params.sessionId, request, {
			cancelToken: headerValue(request.headers["x-input-cancel-token"]),
			filename: headerValue(request.headers["x-input-filename"]),
			contentType: headerValue(request.headers["content-type"]), contentLength: headerValue(request.headers["content-length"]),
		}));
	},
} satisfies TransportHandlers<typeof APP_SERVER_HTTP_BINARY_ROUTE_CATALOG>;

const sseHandlers = {
	session_live: async (context, params, { request, response, parsed, input }) => {
		await writeLiveSseResponse(request, response, getSessionLiveSseRoute(context, {
			...input.liveRoute, ...params,
			lastEventId: headerValue(request.headers["last-event-id"]),
			afterServerMessageId: parsed.query.get("after_server_message_id") ?? undefined,
		}), input.activeSseStreams, input.onLiveStreamReady, input.remoteAuth);
	},
	shell_live_output: async (context, params, { request, response, parsed, input }) => {
		await writeLiveSseResponse(request, response, await getShellLiveOutputSseRoute(context, {
			...input.liveRoute, ...params,
			lastEventId: headerValue(request.headers["last-event-id"]),
			afterServerMessageId: parsed.query.get("after_server_message_id") ?? undefined,
		}), input.activeSseStreams, input.onLiveStreamReady, input.remoteAuth);
	},
} satisfies TransportHandlers<typeof APP_SERVER_HTTP_SSE_ROUTE_CATALOG>;

async function writeArtifactContentResponse(
	request: IncomingMessage,
	response: ServerResponse,
	context: AppServerContext,
	artifactId: string,
	snapshotEventSeq?: number,
	inline = false,
): Promise<void> {
	const abort = new AbortController();
	const disconnect = () => abort.abort();
	response.once?.("close", disconnect);
	let prepared: Awaited<ReturnType<typeof prepareArtifactContentResponseAsync>>;
	const effectiveRangeHeader =
		inline && (request.method === "HEAD" || request.headers["if-range"] !== undefined)
			? undefined
			: headerValue(request.headers.range);
	try {
		prepared = await prepareArtifactContentResponseAsync(
			context,
			artifactId,
			effectiveRangeHeader,
			snapshotEventSeq,
			request.method === "HEAD",
			abort.signal,
			inline,
		);
	} catch (error) {
		if (abort.signal.aborted) return;
		throw error;
	} finally { response.off?.("close", disconnect); }
	if (abort.signal.aborted || response.destroyed) {
		if (prepared.kind === "file") closeSync(prepared.file_descriptor);
		return;
	}
	if (prepared.kind === "json") {
		writeJsonNodeResponse(response, prepared.response);
		return;
	}
	if (prepared.kind === "inline") {
		response.writeHead(prepared.status_code, prepared.headers);
		response.end(request.method === "HEAD" ? undefined : Buffer.from(prepared.bytes));
		return;
	}
	let ownedDescriptor: number | undefined = prepared.file_descriptor;
	try {
		response.writeHead(prepared.status_code, prepared.headers);
		if (request.method === "HEAD" || prepared.headers["content-length"] === "0") {
			response.end();
			return;
		}
		const stream = createReadStream("", {
			fd: prepared.file_descriptor,
			autoClose: true,
			start: prepared.start,
			end: prepared.end,
		});
		ownedDescriptor = undefined;
		await pipeline(stream, response);
	} finally {
		if (ownedDescriptor !== undefined) closeSync(ownedDescriptor);
	}
}

function headerValue(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) return value[0];
	return value;
}

export type InternalAppServerNodeHttpServerInput = AppServerNodeHttpServerInput & {
	activeSseStreams?: Set<SseStringFrameStream>;
	onLiveStreamReady?: (close: () => void) => void;
};
