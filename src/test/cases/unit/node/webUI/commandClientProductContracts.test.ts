import { afterEach, describe, expect, it, vi } from "vitest";
import {
	INPUT_REQUEST_ANSWER_MAX_BYTES,
	parseInputRequestAnswerDraft,
} from "../../../../../core";
import { commandClient } from "../../../../../webUI/data/commandClient";
import { CommandRouteError } from "../../../../../webUI/data/commandErrors";
import { prepareInputRequestAnswer, submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";
import { PRODUCT_COMMAND_RESOURCE_LIMITS } from "../../../../../webUI/data/productCommandRequestContracts";

const requestedBy = {
	actor_id: "actor_captain",
	conversation_id: "conversation_42",
	turn_id: "turn_requester",
} as const;

function acceptedResponse(): Response {
	return {
		ok: true,
		status: 200,
		text: async () => JSON.stringify({ status: "accepted" }),
	} as Response;
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("command client product request admission", () => {
	it("submits exact Text/JSON values through the real Input answer client boundary", async () => {
		const observedAnswers: unknown[] = [];
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, init?: RequestInit) => {
				const body = JSON.parse(String(init?.body)) as {
					payload: { answer: unknown };
				};
				observedAnswers.push(body.payload.answer);
				return new Response(JSON.stringify({ status: "accepted", command_id: "command_answer", command_type: "input_request.answer" }));
			},
		);
		vi.stubGlobal("fetch", fetchMock);
		const cases = [
			{ mode: "text", draft: "  exact text  ", expected: "  exact text  " },
			{ mode: "json", draft: '{"region":"cn","replicas":2}', expected: { region: "cn", replicas: 2 } },
			{ mode: "json", draft: '[1,"two",false]', expected: [1, "two", false] },
			{ mode: "json", draft: "42", expected: 42 },
			{ mode: "json", draft: "true", expected: true },
			{ mode: "json", draft: "null", expected: null },
		] as const;
		for (const [index, sample] of cases.entries()) {
			const admission = parseInputRequestAnswerDraft(sample.mode, sample.draft);
			expect(admission.ok).toBe(true);
			if (!admission.ok) throw new Error(admission.message);
			const command = prepareInputRequestAnswer({
				sessionId: "session_42", requestedBy,
				clientCommandId: `client_typed_answer_${index}`,
			}, { inputRequestId: "input_42", answer: admission.answer });
			const result = await submitPreparedConversationCommand(command);
			expect(result.status).toBe("accepted");
		}
		expect(observedAnswers).toEqual(cases.map((sample) => sample.expected));
		// A blank text draft is refused before any request: an accidental submit must not resume a Flow.
		for (const draft of ["", "   "]) {
			const blank = parseInputRequestAnswerDraft("text", draft);
			expect(blank.ok).toBe(false);
			if (blank.ok) {
				await submitPreparedConversationCommand(prepareInputRequestAnswer({
					sessionId: "session_42", requestedBy, clientCommandId: "client_blank_answer",
				}, { inputRequestId: "input_42", answer: blank.answer }));
			}
		}
		expect(fetchMock).toHaveBeenCalledTimes(cases.length);
	});

	it("accepts the exact encoded UTF-8 limit and rejects oversized or invalid drafts", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				new Response(JSON.stringify({ status: "accepted", command_id: "command_answer", command_type: "input_request.answer" })),
		);
		vi.stubGlobal("fetch", fetchMock);
		const exactUnicode = `${"🙂".repeat(16_383)}xx`;
		expect(new TextEncoder().encode(JSON.stringify(exactUnicode))).toHaveLength(
			INPUT_REQUEST_ANSWER_MAX_BYTES,
		);
		const exact = parseInputRequestAnswerDraft("text", exactUnicode);
		expect(exact.ok).toBe(true);
		if (!exact.ok) throw new Error(exact.message);
		await expect(submitPreparedConversationCommand(prepareInputRequestAnswer({
			sessionId: "session_42", requestedBy,
			clientCommandId: "client_exact_unicode_answer",
		}, { inputRequestId: "input_42", answer: exact.answer }))).resolves.toMatchObject({ status: "accepted" });
		expect(fetchMock).toHaveBeenCalledTimes(1);

		for (const sample of [
			{ mode: "text", draft: `${exactUnicode}x`, code: "maximum" },
			{ mode: "json", draft: '{"broken":', code: "valid JSON" },
		] as const) {
			const admission = parseInputRequestAnswerDraft(sample.mode, sample.draft);
			expect(admission.ok).toBe(false);
			if (!admission.ok) {
				expect(admission.message).toContain(sample.code);
			}
		}
	});

	it("generates collision-resistant Command ids across isolated module loads", async () => {
		vi.resetModules();
		const firstModule = await import("../../../../../webUI/data/commandClient");
		const first = firstModule.createClientCommandId();
		vi.resetModules();
		const secondModule = await import("../../../../../webUI/data/commandClient");
		const second = secondModule.createClientCommandId();
		expect(first).toMatch(/^client_command_web_[0-9a-f-]{36}$/);
		expect(second).toMatch(/^client_command_web_[0-9a-f-]{36}$/);
		expect(second).not.toBe(first);
	});

	it("explains when the Nimblings server cannot be reached", async () => {
		vi.stubGlobal("fetch", async () => {
			throw new TypeError("Failed to fetch");
		});

		await expect(
			commandClient.controlCaptainTurn({
				sessionId: "session_42",
				conversationId: "conversation_42",
				turnId: "turn_interrupted_42",
				action: "resume",
				requestedBy,
				clientCommandId: "client_unreachable_captain_queue",
			}),
		).rejects.toThrow(
			"Could not reach the Nimblings server. Check that it is still running and that the local network or proxy allows localhost.",
		);
	});

	it("posts an exact historical Graph restore command", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		await commandClient.restoreGraphPreview({
			sessionId: "session_42",
			graphId: "graph_1",
			basePreviewId: "preview_3",
			basePreviewHash: "hash_3",
			sourcePreviewId: "preview_1",
			sourcePreviewHash: "hash_1",
			requestedBy,
			clientCommandId: "client_restore",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"/sessions/session_42/graph-previews/restore",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					client_command_id: "client_restore",
					payload: {
						graph_id: "graph_1",
						base_preview_id: "preview_3",
						base_preview_hash: "hash_3",
						source_preview_id: "preview_1",
						source_preview_hash: "hash_1",
						requested_by: requestedBy,
					},
				}),
			}),
		);
	});

	it("posts an exact interrupted Captain Turn resume command", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		await commandClient.controlCaptainTurn({
			sessionId: "session_42",
			conversationId: "conversation_42",
			turnId: "turn_interrupted_42",
			action: "resume",
			requestedBy,
			clientCommandId: "client_resume_captain_queue",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"/sessions/session_42/captain-turns/turn_interrupted_42/resume",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					client_command_id: "client_resume_captain_queue",
					payload: {
						conversation_id: "conversation_42",
						requested_by: requestedBy,
					},
				}),
			}),
		);
	});

	it("posts a Teammate's interrupted Turn resume to the Teammate's own route, not Captain's", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		await commandClient.resumeAgentTurn({
			sessionId: "session_42",
			conversationId: "conversation_teammate_42",
			turnId: "turn_interrupted_42",
			requestedBy,
			clientCommandId: "client_resume_agent",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"/sessions/session_42/agent-turns/turn_interrupted_42/resume",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({
					client_command_id: "client_resume_agent",
					payload: {
						conversation_id: "conversation_teammate_42",
						requested_by: requestedBy,
					},
				}),
			}),
		);
	});

	it("posts direct Captain pause, continue, and resume commands without confirmation", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		for (const action of ["pause", "continue", "resume"] as const) {
			await commandClient.controlCaptainTurn({
				sessionId: "session_42",
				conversationId: "conversation_42",
				turnId: "turn_42",
				action,
				requestedBy,
				clientCommandId: `client_captain_${action}`,
			});
		}

		for (const action of ["pause", "continue", "resume"] as const) {
			expect(fetchMock).toHaveBeenCalledWith(
				`/sessions/session_42/captain-turns/turn_42/${action}`,
				expect.objectContaining({
					method: "POST",
					body: JSON.stringify({
						client_command_id: `client_captain_${action}`,
						payload: {
							conversation_id: "conversation_42",
							requested_by: requestedBy,
						},
					}),
				}),
			);
		}
	});

	it("sends bounded long user content without widening command identities", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			commandClient.updateAINode({
				sessionId: "session_42",
				graphId: "graph_42",
				baseSnapshotId: "snapshot_42",
				graphNodeId: "node_42",
				initialPrompt: "x".repeat(
					PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength,
				),
				clientCommandId: "client_long_user_content",
			}),
		).resolves.toEqual({ status: "accepted" });
		await expect(
			commandClient.updateAINode({
				sessionId: "session_42",
				graphId: "graph_42",
				baseSnapshotId: "snapshot_42",
				graphNodeId: "node_42",
				initialPrompt: "x".repeat(
					PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength + 1,
				),
				clientCommandId: "client_too_long_user_content",
			}),
		).rejects.toBeInstanceOf(CommandRouteError);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("rejects every malformed product command before the sole fake fetch", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		const malformed: ReadonlyArray<readonly [string, () => Promise<unknown>]> =
			[
				[
					"client command id",
					() =>
						commandClient.cancelFlowRun({
							sessionId: "session_42",
							flowRunId: "flow_run_42",
							clientCommandId: "client command invalid",
						}),
				],
				[
					"requested-by actor",
					() =>
						commandClient.cancelFlowRun({
							sessionId: "session_42",
							flowRunId: "flow_run_42",
							requestedBy: { actor_id: "actor invalid" },
							clientCommandId: "client_bad_actor",
						}),
				],
				[
					"requested-by conversation",
					() =>
						commandClient.cancelFlowRun({
							sessionId: "session_42",
							flowRunId: "flow_run_42",
							requestedBy: {
								actor_id: "actor_captain",
								conversation_id: "conversation invalid",
							},
							clientCommandId: "client_bad_conversation",
						}),
				],
				[
					"requested-by turn",
					() =>
						commandClient.cancelFlowRun({
							sessionId: "session_42",
							flowRunId: "flow_run_42",
							requestedBy: { actor_id: "actor_captain", turn_id: "turn invalid" },
							clientCommandId: "client_bad_turn",
						}),
				],
				[
					"session id",
					() =>
						commandClient.cancelFlowRun({
							sessionId: "session invalid",
							flowRunId: "flow_run_42",
							clientCommandId: "client_bad_session",
						}),
				],
				[
					"graph-version id",
					() =>
						commandClient.runGraphVersion({
							sessionId: "session_42",
							graphId: "graph_42",
							graphVersionId: "graph version invalid",
							clientCommandId: "client_bad_graph_version",
						}),
				],
				[
					"flow-run id",
					() =>
						commandClient.resumeFlowRun({
							sessionId: "session_42",
							flowRunId: "FlowRun invalid",
							clientCommandId: "client_bad_flow_run",
						}),
				],
			];

		const actual: Record<string, { rejected: boolean; fetched: boolean }> = {};
		for (const [label, invoke] of malformed) {
			const callsBefore = fetchMock.mock.calls.length;
			let rejected = false;
			try {
				await invoke();
			} catch (error) {
				rejected = error instanceof CommandRouteError;
			}
			actual[label] = {
				rejected,
				fetched: fetchMock.mock.calls.length > callsBefore,
			};
		}
		expect(Object.keys(actual)).toHaveLength(malformed.length);
		expect(actual).toEqual(
			Object.fromEntries(
				malformed.map(([label]) => [label, { rejected: true, fetched: false }]),
			),
		);
	});

	it("keeps every valid product command family byte-exact", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		await commandClient.confirmGraphPreview({
			sessionId: "session_42",
			graphId: "graph_42",
			previewId: "preview_42",
			previewHash: "hash_42",
			requestedBy,
			clientCommandId: "client_confirm",
		});
		await commandClient.runGraphVersion({
			sessionId: "session_42",
			graphId: "graph_42",
			graphVersionId: "graph_version_42",
			requestedBy,
			clientCommandId: "client_run",
		});
		await commandClient.pauseFlowRun({
			sessionId: "session_42",
			flowRunId: "flow_run_42",
			requestedBy,
			clientCommandId: "client_pause",
		});
		await commandClient.resumeFlowRun({
			sessionId: "session_42",
			flowRunId: "flow_run_42",
			requestedBy,
			clientCommandId: "client_resume",
		});
		await commandClient.cancelFlowRun({
			sessionId: "session_42",
			flowRunId: "flow_run_42",
			requestedBy,
			clientCommandId: "client_cancel",
		});

		expect(
			fetchMock.mock.calls.map(([path, init]) => {
				if (!init) throw new Error("expected command request init");
				return {
					path,
					method: init.method,
					headers: init.headers,
					body: init.body,
				};
			}),
		).toEqual([
			{
				path: "/sessions/session_42/graph-previews/confirm",
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: '{"client_command_id":"client_confirm","payload":{"graph_id":"graph_42","preview_id":"preview_42","confirmed":true,"preview_hash":"hash_42","source":"webui_graph_preview_confirm","requested_by":{"actor_id":"actor_captain","conversation_id":"conversation_42","turn_id":"turn_requester"}}}',
			},
			{
				path: "/sessions/session_42/graph-versions/graph_version_42/runs",
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: '{"client_command_id":"client_run","payload":{"graph_id":"graph_42","requested_by":{"actor_id":"actor_captain","conversation_id":"conversation_42","turn_id":"turn_requester"}}}',
			},
			{
				path: "/sessions/session_42/flow-runs/flow_run_42/pause",
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: '{"client_command_id":"client_pause","payload":{"requested_by":{"actor_id":"actor_captain","conversation_id":"conversation_42","turn_id":"turn_requester"}}}',
			},
			{
				path: "/sessions/session_42/flow-runs/flow_run_42/resume",
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: '{"client_command_id":"client_resume","payload":{"requested_by":{"actor_id":"actor_captain","conversation_id":"conversation_42","turn_id":"turn_requester"}}}',
			},
			{
				path: "/sessions/session_42/flow-runs/flow_run_42/cancel",
				method: "POST",
				headers: {
					accept: "application/json",
					"content-type": "application/json",
				},
				body: '{"client_command_id":"client_cancel","payload":{"requested_by":{"actor_id":"actor_captain","conversation_id":"conversation_42","turn_id":"turn_requester"}}}',
			},
		]);
	});

	it("[RED A] rejects accessor-backed public inputs with CommandRouteError and zero fetches", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		const changingAccessor = (
			first: string,
			second: string | Error,
		): { readonly get: () => string; readonly calls: () => number } => {
			let calls = 0;
			return {
				get: () => {
					calls += 1;
					if (calls > 1 && second instanceof Error) throw second;
					return calls === 1 ? first : (second as string);
				},
				calls: () => calls,
			};
		};
		const flowRunId = changingAccessor("flow_run_42", "FlowRun invalid");
		const flowInput = {
			sessionId: "session_42",
			clientCommandId: "client_accessor_flow",
		} as Record<string, unknown>;
		Object.defineProperty(flowInput, "flowRunId", {
			enumerable: true,
			configurable: true,
			get: flowRunId.get,
		});

		const changingActor = changingAccessor("actor_captain", "actor invalid");
		const changingRequester = {} as Record<string, unknown>;
		Object.defineProperty(changingRequester, "actor_id", {
			enumerable: true,
			configurable: true,
			get: changingActor.get,
		});
		const throwingActor = changingAccessor(
			"actor_captain",
			new Error("actor second read"),
		);
		const throwingRequester = {} as Record<string, unknown>;
		Object.defineProperty(throwingRequester, "actor_id", {
			enumerable: true,
			configurable: true,
			get: throwingActor.get,
		});

		const changingSession = changingAccessor("session_42", "session invalid");
		const changingRouteInput = {
			flowRunId: "flow_run_42",
			clientCommandId: "client_accessor_route",
		} as Record<string, unknown>;
		Object.defineProperty(changingRouteInput, "sessionId", {
			enumerable: true,
			configurable: true,
			get: changingSession.get,
		});
		const throwingSession = changingAccessor(
			"session_42",
			new Error("route second read"),
		);
		const throwingRouteInput = {
			flowRunId: "flow_run_42",
			clientCommandId: "client_accessor_route_throw",
		} as Record<string, unknown>;
		Object.defineProperty(throwingRouteInput, "sessionId", {
			enumerable: true,
			configurable: true,
			get: throwingSession.get,
		});

		let requesterCalls = 0;
		const optionalInput = {
			sessionId: "session_42",
			flowRunId: "flow_run_42",
			clientCommandId: "client_accessor_optional",
		} as Record<string, unknown>;
		Object.defineProperty(optionalInput, "requestedBy", {
			enumerable: true,
			configurable: true,
			get() {
				requesterCalls += 1;
				return requestedBy;
			},
		});

		let proxyTrapCalls = 0;
		const hostileInput = new Proxy(
			{
				sessionId: "session_42",
				flowRunId: "flow_run_42",
				clientCommandId: "client_accessor_proxy",
			},
			{
				getOwnPropertyDescriptor() {
					proxyTrapCalls += 1;
					throw new Error("descriptor trap");
				},
			},
		);

		const cases = [
			{
				label: "top-level required id",
				invoke: () => commandClient.cancelFlowRun(flowInput as never),
				calls: flowRunId.calls,
			},
			{
				label: "nested changing actor",
				invoke: () =>
					commandClient.cancelFlowRun({
						sessionId: "session_42",
						flowRunId: "flow_run_42",
						requestedBy: changingRequester as never,
						clientCommandId: "client_accessor_actor",
					}),
				calls: changingActor.calls,
			},
			{
				label: "nested throwing actor",
				invoke: () =>
					commandClient.cancelFlowRun({
						sessionId: "session_42",
						flowRunId: "flow_run_42",
						requestedBy: throwingRequester as never,
						clientCommandId: "client_accessor_actor_throw",
					}),
				calls: throwingActor.calls,
			},
			{
				label: "changing route id",
				invoke: () =>
					commandClient.cancelFlowRun(changingRouteInput as never),
				calls: changingSession.calls,
			},
			{
				label: "throwing route id",
				invoke: () =>
					commandClient.cancelFlowRun(throwingRouteInput as never),
				calls: throwingSession.calls,
			},
			{
				label: "optional own field",
				invoke: () => commandClient.cancelFlowRun(optionalInput as never),
				calls: () => requesterCalls,
			},
			{
				label: "hostile descriptor trap",
				invoke: () => commandClient.cancelFlowRun(hostileInput as never),
				calls: () => proxyTrapCalls,
			},
		] as const;

		for (const candidate of cases) {
			const callsBefore = fetchMock.mock.calls.length;
			let rejection: unknown;
			try {
				await Promise.resolve().then(candidate.invoke);
			} catch (error) {
				rejection = error;
			}
			expect
				.soft(rejection, `${candidate.label}: public error`)
				.toBeInstanceOf(CommandRouteError);
			expect
				.soft(fetchMock.mock.calls.length, `${candidate.label}: fetch count`)
				.toBe(callsBefore);
			if (candidate.label !== "hostile descriptor trap") {
				expect
					.soft(candidate.calls(), `${candidate.label}: accessor calls`)
					.toBe(0);
			}
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("[RED A coverage] rejects every product-family public field accessor before fetch", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		type ProductFamilyCase = Readonly<{
			label: string;
			input: Readonly<Record<string, unknown>>;
			invoke: (input: Record<string, unknown>) => Promise<unknown>;
		}>;
		const families: readonly ProductFamilyCase[] = [
			{
				label: "preview confirm",
				input: {
					sessionId: "session_42",
					graphId: "graph_42",
					previewId: "preview_42",
					previewHash: "hash_42",
					requestedBy,
					clientCommandId: "client_accessor_confirm",
				},
				invoke: (input) => commandClient.confirmGraphPreview(input as never),
			},
			{
				label: "FlowRun",
				input: {
					sessionId: "session_42",
					graphId: "graph_42",
					graphVersionId: "graph_version_42",
					requestedBy,
					clientCommandId: "client_accessor_run",
				},
				invoke: (input) => commandClient.runGraphVersion(input as never),
			},
			...(["resume", "cancel"] as const).map(
				(mode): ProductFamilyCase => ({
					label: `flow ${mode}`,
					input: {
						sessionId: "session_42",
						flowRunId: "flow_run_42",
						requestedBy,
						clientCommandId: `client_accessor_${mode}`,
					},
					invoke: (input) =>
						commandClient[
							mode === "resume" ? "resumeFlowRun" : "cancelFlowRun"
						](input as never),
				}),
			),
		];

		for (const family of families) {
			for (const field of Object.keys(family.input)) {
				let accessorCalls = 0;
				const accessorInput = { ...family.input };
				const fieldValue = family.input[field];
				Object.defineProperty(accessorInput, field, {
					configurable: true,
					enumerable: true,
					get() {
						accessorCalls += 1;
						return fieldValue;
					},
				});
				await expect(
					Promise.resolve().then(() => family.invoke(accessorInput)),
					`${family.label}.${field}`,
				).rejects.toBeInstanceOf(CommandRouteError);
				expect
					.soft(accessorCalls, `${family.label}.${field}: accessor calls`)
					.toBe(0);
			}
			await expect(
				Promise.resolve().then(() => family.invoke(null as never)),
				`${family.label}: null input`,
			).rejects.toBeInstanceOf(CommandRouteError);
		}

		for (const field of Object.keys(requestedBy)) {
			let accessorCalls = 0;
			const accessorRequester = { ...requestedBy } as Record<string, unknown>;
			const fieldValue = accessorRequester[field];
			Object.defineProperty(accessorRequester, field, {
				configurable: true,
				enumerable: true,
				get() {
					accessorCalls += 1;
					return fieldValue;
				},
			});
			await expect(
				commandClient.cancelFlowRun({
					sessionId: "session_42",
					flowRunId: "flow_run_42",
					requestedBy: accessorRequester as never,
					clientCommandId: `client_accessor_requester_${field}`,
				}),
			).rejects.toBeInstanceOf(CommandRouteError);
			expect
				.soft(accessorCalls, `requestedBy.${field}: accessor calls`)
				.toBe(0);
		}

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("[RED B] keeps the actual fake-fetch client aligned at 256/257 and exact resource boundaries", async () => {
		const fetchMock = vi.fn(
			async (ignoredInput: RequestInfo | URL, ignoredInit?: RequestInit) =>
				acceptedResponse(),
		);
		vi.stubGlobal("fetch", fetchMock);

		for (const length of [256, 257, 4_096]) {
			await expect(
				commandClient.cancelFlowRun({
					sessionId: "session_42",
					flowRunId: "flow_run_42",
					clientCommandId: "c".repeat(length),
				}),
			).resolves.toEqual({ status: "accepted" });
		}
		// "/sessions/<id>/flow-runs/flow_run_42/cancel" is the id plus 39 characters; the path limit is 4096.
		for (const sessionLength of [4_056, 4_057]) {
			await expect(
				commandClient.cancelFlowRun({
					sessionId: "s".repeat(sessionLength),
					flowRunId: "flow_run_42",
					clientCommandId: `client_path_${sessionLength}`,
				}),
			).resolves.toEqual({ status: "accepted" });
		}
		expect(fetchMock).toHaveBeenCalledTimes(5);

		await expect(
			commandClient.cancelFlowRun({
				sessionId: "session_42",
				flowRunId: "flow_run_42",
				clientCommandId: "c".repeat(4_097),
			}),
		).rejects.toBeInstanceOf(CommandRouteError);
		await expect(
			commandClient.cancelFlowRun({
				sessionId: "s".repeat(4_058),
				flowRunId: "flow_run_42",
				clientCommandId: "client_path_above",
			}),
		).rejects.toBeInstanceOf(CommandRouteError);
		expect(fetchMock).toHaveBeenCalledTimes(5);
	});
});

