import { graphSourceArgs } from "../../../support/builders/graphSource";
import { describe, expect, it, vi } from "vitest";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	postCaptainUserMessageRoute,
	readCommandDetail,
	readConversationTurnPage,
	readGraphPreview,
} from "../../../../server";
import type { CommandDetailDTO } from "../../../../server/runtime/commandRouteContracts";
import type { ConversationTurnPageDTO } from "../../../../server/conversations/conversationTurnContracts";
import type { JsonValue } from "../../../../core";
import {
	type AdapterStreamInput,
} from "../../../../model";
import {
	FakeProviderAdapter,
	type FakeProviderEvent,
} from "../../../support/fakes/modelProviderFake";
import { ensureCaptainActorConversation } from "../../../../storage";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { openTempSessionDb } from "../../../support/storage/tempSessionDbHooks";
import { designSeedScenario, graphActionScenario } from "../../../support/replay/engine/runtimeHarness.support";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import {
	type CaptainCommandTerminal,
	waitForCaptainCommand,
} from "../../../tooling/replay/engine/captainCommand";
import {
	type AppServerRequest,
	executeScenarioActions,
	resolveCaptainCommandTerminal,
} from "../../../tooling/replay/engine/runtime";
import { createActionDeadline } from "../../../tooling/replay/engine/waitObserver";
import { commandClient } from "../../../../webUI/data/commandClient";
import { flowRunRequestedBy } from "../../../../webUI/graphs/graphRevisionCard";
import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";
import type { AuthorCheckpointActionState } from "../../../tooling/replay/engine/authorCheckpointState";

const sessionId = "session_test";
const actionId = "captain-prompt-01";
const commandId = "command_exact";
const turnId = "turn_exact";
const conversationRef = {
	kind: "conversation" as const,
	session_id: sessionId,
	conversation_id: "conversation_captain",
};
const turnRef = {
	kind: "conversation_turn" as const,
	session_id: sessionId,
	conversation_id: "conversation_captain",
	turn_id: turnId,
};
const admission = {
	status: "accepted",
	command_id: commandId,
	target_ref: conversationRef,
};

function command(
	status: CommandDetailDTO["command_status"] = "applied",
): CommandDetailDTO {
	return {
		status: "ok",
		kind: "command",
		session_id: sessionId,
		command_id: commandId,
		command_type: "captain.send_message",
		command_status: status,
		queue: { scope: "conversation:conversation_captain", sequence: 1 },
		target: {
			kind: "conversation_send",
			conversation_id: "conversation_captain",
			input_item_id: "input_exact",
		},
		...(status === "applied"
			? { effect: { kind: "turn" as const, turn_id: turnId } }
			: {}),
		created_at: "2026-09-14T00:00:00.000Z",
		updated_at: "2026-09-14T00:00:00.000Z",
		creation_event_seq: 1,
		last_event_seq: 2,
		view_boundary: { kind: "current_latest" },
		target_ref: conversationRef,
		related_refs: [],
	};
}

function turn(
	status: ConversationTurnPageDTO["turn_status"] = "completed",
): ConversationTurnPageDTO {
	return {
		status: "ok",
		kind: "conversation_turn",
		session_id: sessionId,
		conversation_id: "conversation_captain",
		turn_id: turnId,
		title: "Exact Captain Turn",
		turn_status: status,
		target_ref: turnRef,
		read_model_hints: [],
		related_refs: [],
		turn: {
			turn_id: turnId,
			conversation_id: "conversation_captain",
			turn_ordinal: 1,
			status,
			actor: {
				kind: "actor",
				actor_id: "actor_captain",
				actor_kind: "captain",
				lifecycle: "active",
			},
			input_item_id: "input_exact",
			input_item: {
				item_id: "input_exact",
				conversation_id: "conversation_captain",
				item_ordinal: 1,
				item_kind: "user_input",
				accepted_command_id: commandId,
				accepted_client_command_id: `normalized_${actionId}`,
				body: { kind: "none" },
				artifact_refs: [],
				created_at: "2026-09-14T00:00:00.000Z",
			},
			retry_captain_turn_id: turnId,
			retry_ordinal: 0,
			ready_event_seq: 2,
			items: [],
			dependencies: [],
			target_ref: turnRef,
			created_at: "2026-09-14T00:00:00.000Z",
		},
	};
}

function waitInput(responses: unknown[]) {
	const request = vi.fn(
		async (ignoredRequest: {
			method: "GET" | "POST";
			path: string;
			signal?: AbortSignal;
		}) => {
			if (responses.length === 0)
				throw new Error("Unexpected additional public request.");
			return responses.shift();
		},
	);
	return {
		action_id: actionId,
		session_id: sessionId,
		admission,
		deadline: createActionDeadline({
			action_id: actionId,
			timeout_ms: 1_000,
		}),
		request,
		retry_delay: vi.fn(async () => {}),
		resolve_terminal: vi.fn(() => ({ result_ref: turnRef })),
	};
}

describe("normalized Captain Command admission", () => {
	it("polls only the admitted Command and its applied Turn until completion", async () => {
		const input = waitInput([
			command("queued"),
			command(),
			turn("running"),
			command(),
			turn(),
		]);
		await expect(waitForCaptainCommand(input)).resolves.toMatchObject({
			status: "completed",
			result_ref: turnRef,
		});
		expect(input.request.mock.calls.map(([request]) => request)).toEqual([
			{
				method: "GET",
				path: `/sessions/${sessionId}/commands/${commandId}`,
				signal: input.deadline.abort_controller.signal,
			},
			{
				method: "GET",
				path: `/sessions/${sessionId}/commands/${commandId}`,
				signal: input.deadline.abort_controller.signal,
			},
			{
				method: "GET",
				path: `/sessions/${sessionId}/conversations/conversation_captain/turns/${turnId}`,
				signal: input.deadline.abort_controller.signal,
			},
			{
				method: "GET",
				path: `/sessions/${sessionId}/commands/${commandId}`,
				signal: input.deadline.abort_controller.signal,
			},
			{
				method: "GET",
				path: `/sessions/${sessionId}/conversations/conversation_captain/turns/${turnId}`,
				signal: input.deadline.abort_controller.signal,
			},
		]);
		expect(input.resolve_terminal).toHaveBeenCalledOnce();
		expect(input.retry_delay).toHaveBeenCalledTimes(2);
	});

	it.each(["command", "turn", "client_command", "input"] as const)(
		"rejects a different %s identity",
		async (mismatch) => {
			const detail = command();
			const page = turn();
			if (mismatch === "command") detail.command_id = "other_command";
			if (mismatch === "turn") page.turn_id = "other_turn";
			if (mismatch === "client_command")
				page.turn.input_item!.accepted_client_command_id = "other_client";
			if (mismatch === "input") page.turn.input_item_id = "other_input";
			const input = waitInput([detail, page]);
			await expect(waitForCaptainCommand(input)).rejects.toThrow(
				/differs|exact applied input/u,
			);
			expect(input.resolve_terminal).not.toHaveBeenCalled();
		},
	);

	it("rejects an applied command whose Turn effect changes while waiting", async () => {
		const moved = command();
		moved.effect = { kind: "turn", turn_id: "other_turn" };
		await expect(
			waitForCaptainCommand(
				waitInput([command(), turn("running"), moved]),
			),
		).rejects.toThrow("stable exact Turn");
	});

	it.each(["failed", "cancelled"] as const)(
		"reports a %s command without resolving a successful result",
		async (status) => {
			const detail = command(status);
			detail.failure_code = "fixture_failure";
			const input = waitInput([detail]);
			await expect(waitForCaptainCommand(input)).resolves.toMatchObject({
				status: "failed",
				error: {
					code: "captain_user_message_failed",
					message: expect.stringContaining("fixture_failure"),
				},
			});
			expect(input.resolve_terminal).not.toHaveBeenCalled();
		},
	);

	it("preserves the authenticated authoring failure message from the exact terminal resolver", async () => {
		const input = waitInput([command(), turn("failed")]);
		await expect(
			waitForCaptainCommand({
				...input,
				resolve_terminal: () => ({
					failure_message: "Missing response for captain Turn 1 call 2.",
				}),
			}),
		).resolves.toMatchObject({
			status: "failed",
			error: {
				code: "captain_user_message_failed",
				message: "Missing response for captain Turn 1 call 2.",
			},
		});
	});

	it("aborts a hung Command read on the original deadline and does not retry", async () => {
		const input = waitInput([]);
		let signal: AbortSignal | undefined;
		const request = vi.fn(async (value: { signal?: AbortSignal }) => {
			signal = value.signal;
			return new Promise<never>(() => {});
		});
		const deadline = createActionDeadline({
			action_id: actionId,
			timeout_ms: 20,
		});
		await expect(
			waitForCaptainCommand({ ...input, request, deadline }),
		).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
		expect(signal).toBe(deadline.abort_controller.signal);
		expect(signal?.aborted).toBe(true);
		expect(request).toHaveBeenCalledOnce();
		expect(input.resolve_terminal).not.toHaveBeenCalled();
	});

	it.each(["accepted", "completed"] as const)(
		"executes one Captain POST when its response is %s",
		async (status) => {
			const posts: string[] = [];
			const result = await executeScenarioActions({
				scenario_input: designSeedScenario(),
				resolve_graph_binding: () => {
					throw new Error("No Graph was created.");
				},
				resolve_captain_command_terminal: () => ({ result_ref: turnRef }),
				request: async (request) => {
					if (request.method === "POST") posts.push(request.path);
					if (request.path === "/sessions")
						return {
							status: "completed",
							result_ref: { kind: "session", session_id: sessionId },
						};
					if (request.path.endsWith("/captain-turns")) {
						expect(request.body).toEqual({ client_command_id: expect.any(String), payload: {
							input_content: { parts: [{ type: "text", text: expect.any(String) }] }, conversation_id: "conversation_captain",
							requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
						} });
						return status === "accepted"
							? admission
							: { status, result_ref: turnRef };
					}
					if (request.path.endsWith(`/commands/${commandId}`)) return command();
					if (request.path.endsWith(`/turns/${turnId}`)) return turn();
					throw new Error(`Unexpected request ${request.path}`);
				},
			});
			expect(posts).toEqual(["/sessions", `/sessions/${sessionId}/captain-turns`]);
			expect(result.executed_action_ids).toEqual([
				"session-create-01",
				actionId,
			]);
		},
	);

	it("retains the failed Captain action coordinate used to authenticate an authoring wait", async () => {
		const message = "Missing response for captain Turn 1 call 1.";
		await expect(
			executeScenarioActions({
				scenario_input: designSeedScenario(),
				resolve_graph_binding: () => {
					throw new Error("No Graph was created.");
				},
				resolve_captain_command_terminal: () => ({ failure_message: message }),
				request: async ({ path }) => {
					if (path === "/sessions")
						return {
							status: "completed",
							result_ref: { kind: "session", session_id: sessionId },
						};
					if (path.endsWith("/captain-turns")) return admission;
					if (path.endsWith(`/commands/${commandId}`)) return command();
					if (path.endsWith(`/turns/${turnId}`)) return turn("failed");
					throw new Error(`Unexpected request ${path}`);
				},
			}),
		).rejects.toMatchObject({
			code: "APP_SERVER_ACTION_FAILED",
			productError: { code: "captain_user_message_failed", message },
			actionIdentity: {
				action_id: actionId,
				action_kind: "captain.prompt.submit",
				session_id: sessionId,
				coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		});
	});
});

describe("Captain-published Graph page Run references", () => {
	function fixture(asyncCaptain: boolean, fault?: "unpublished" | "version mismatch" | "wrong graph") {
		const original = graphActionScenario();
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: original.scenario.actions.map(action => action.kind === "captain.prompt.submit" && asyncCaptain ? { ...action, wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed" } } : action) }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		const preview = { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: "owned-preview" };
		const calls: string[] = [];
		const input = {
			scenario_input: scenario,
			resolve_graph_binding: () => "owned-graph",
			resolve_captain_graph_preview: vi.fn(async (): Promise<{ result_ref?: Record<string, unknown>; settled: boolean }> => ({ result_ref: preview, settled: true })),
			observe_runtime: async () => ({ available: true, request_path: null, fingerprint: null, event_seq: null, flow_status: null, business_identity: null }),
			request: async ({ path, method }: { path: string; method: string }): Promise<unknown> => {
				calls.push(`${method} ${path}`);
				if (path === "/sessions") return { status: "completed", result_ref: { session_id: sessionId } };
				if (path.endsWith("/captain-turns")) return asyncCaptain ? admission : { status: "completed", result_ref: preview };
				if (path.endsWith("/graph-previews/owned-preview")) return { status: "ok", session_id: sessionId, ...preview, preview_hash: "owned-hash", created_by_actor_id: "actor_captain", confirmed_graph_version_id: fault === "unpublished" ? undefined : "published-version" };
				if (path.endsWith("/graph-previews/confirm")) return { status: "already_applied", current_ref: { kind: "graph_version", session_id: sessionId, graph_version_id: fault === "version mismatch" ? "another-version" : "published-version" } };
				if (path.endsWith("/graph-versions/published-version")) return { status: "ok", session_id: sessionId, graph_id: fault === "wrong graph" ? "another-graph" : "owned-graph", graph_version_id: fault === "version mismatch" ? "another-version" : "published-version" };
				if (path.endsWith("/graph-versions/published-version/runs")) return { status: "accepted", target_ref: { kind: "flow_run", flow_run_id: "page-run" } };
				throw new Error(`Unexpected request ${method} ${path}`);
			},
		};
		return { input, calls };
	}
	function revisingFixture() {
		const { input } = fixture(true);
		const original = input.scenario_input;
		const first = original.model_responses[0]!;
		const create = first.response.tool_calls![0]!;
		const captainAction = original.scenario.actions.find(action => action.kind === "captain.prompt.submit")!;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario,
			graph_bindings: original.scenario.graph_bindings.map(binding => ({ ...binding, later_revision_sources: [{ kind: "captain_graph_update_tool_call", captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, tool_call_id: "revise-preview" }] })),
			actions: original.scenario.actions.flatMap(action => action.kind === "captain.prompt.submit" ? [
				{ ...action, wait_for: { kind: "command.result", status: "accepted" } },
				{ action_id: "waitCaptainCompleted", kind: "ui.wait_for", target: { ref: { type: "session", scope: "current" } }, payload: {}, wait_for: captainAction.wait_for, timeout_ms: captainAction.timeout_ms },
			] : [action]),
		}), [...original.conversation, { kind: "model_response", role: "assistant", entry_id: "response-revised-preview", channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, content: null,
			tool_calls: [{ tool_call_id: "revise-preview", tool_id: "tool:graph.update", arguments_json: { base: "owned-graph", ...create.arguments_json as Record<string, JsonValue> } }],
		}].map(entry => JSON.stringify(entry)).join("\n"));
		let completed = false;
		input.observe_runtime = async () => { completed = true; return { available: true, request_path: null, fingerprint: null, event_seq: null, flow_status: null, business_identity: null }; };
		input.resolve_captain_graph_preview.mockImplementation(async () => ({ result_ref: { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: completed ? "preview-2" : "preview-1" }, settled: completed }));
		const fallback = input.request;
		const confirmations: string[] = [], runs: string[] = [];
		const requests: { path: string; method: string; body?: unknown }[] = [];
		input.request = async (request: { path: string; method: string; body?: unknown }) => {
			requests.push(request);
			const preview = /\/graph-previews\/(preview-[12])$/.exec(request.path)?.[1];
			if (preview) return { status: "ok", session_id: sessionId, graph_id: "owned-graph", graph_preview_id: preview, preview_hash: `hash-${preview}`, created_by_actor_id: "actor_captain", created_by_conversation_id: "conversation_captain", created_by_turn_id: `owner-${preview}` };
			if (request.path.endsWith("/graph-previews/confirm")) {
				const id = (request.body as { payload: { preview_id: string } }).payload.preview_id;
				confirmations.push(id);
				return { status: "completed", result_ref: { kind: "graph_version", graph_version_id: `version-${id}` } };
			}
			if (request.path.endsWith("/runs")) { runs.push(request.path); return { status: "accepted", target_ref: { kind: "flow_run", flow_run_id: "page-run" } }; }
			return fallback(request);
		};
		return { input, confirmations, runs, requests };
	}
	it("confirms the final P2 and runs its version after observing P1 before Captain completion", async () => {
		const { input, confirmations, runs } = revisingFixture();
		await executeScenarioActions(input);
		expect(confirmations).toEqual(["preview-2"]);
		expect(runs).toEqual([`/sessions/${sessionId}/graph-versions/version-preview-2/runs`]);
	});
	it("preserves the confirmed version, hash and requester while the same preview stays pending", async () => {
		const { input, confirmations, runs, requests } = revisingFixture();
		const original = input.scenario_input;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: original.scenario.actions.filter(action => action.action_id !== "waitCaptainCompleted").flatMap(action => action.kind === "graph.preview.confirm" ? [{ ...action, action_id: "read-preview-before-confirm", kind: "graph.preview.wait" }, action] : [action]) }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		let observations = 0;
		input.resolve_captain_graph_preview.mockImplementation(async () => ({ result_ref: { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: "preview-1" }, settled: ++observations === 6 }));
		const result = await executeScenarioActions(input);
		expect(confirmations).toEqual(["preview-1"]);
		expect(runs).toEqual([`/sessions/${sessionId}/graph-versions/version-preview-1/runs`]);
		expect(result.graphs[0]?.graph_version_id).toBe("version-preview-1");
		// After Captain, before/after preview read and confirm, before Run: removed only at the sixth read.
		expect(input.resolve_captain_graph_preview).toHaveBeenCalledTimes(6);
		expect(requests.filter(request => request.method === "GET")).toHaveLength(2);
		for (const request of requests.filter(request => request.path.endsWith("/confirm") || request.path.endsWith("/runs"))) {
			expect(request.body).toMatchObject({ payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
		}
	});
	it("removes a settled Captain without a successful Graph result rather than polling it forever", async () => {
		const { input } = revisingFixture();
		const original = input.scenario_input;
		const wait = original.scenario.actions.find(action => action.action_id === "waitCaptainCompleted")!;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: [original.scenario.actions[0], original.scenario.actions[1], wait, { ...wait, action_id: "wait-again" }] }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		input.resolve_captain_graph_preview.mockResolvedValue({ settled: true });
		expect((await executeScenarioActions(input)).graphs).toEqual([]);
		expect(input.resolve_captain_graph_preview).toHaveBeenCalledTimes(1);
	});
	it("requires a new confirmation when P2 appears after P1 was already confirmed", async () => {
		const { input, confirmations, runs } = revisingFixture();
		const original = input.scenario_input;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: original.scenario.actions.filter(action => action.action_id !== "waitCaptainCompleted") }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		input.resolve_captain_graph_preview.mockImplementation(async () => ({ result_ref: { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: confirmations.length ? "preview-2" : "preview-1" }, settled: confirmations.length > 0 }));
		await expect(executeScenarioActions(input)).rejects.toMatchObject({ code: "ACTION_REFERENCE_UNRESOLVED", message: "GraphVersion reference is unavailable at this action." });
		expect(confirmations).toEqual(["preview-1"]);
		expect(runs).toEqual([]);
	});
	it("uses only P2's confirmation on the equivalent synchronous completed Captain path", async () => {
		const { input, confirmations, runs } = revisingFixture();
		const original = input.scenario_input;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, actions: original.scenario.actions.filter(action => action.action_id !== "waitCaptainCompleted").map(action => action.kind === "captain.prompt.submit" ? { ...action, wait_for: { kind: "none" } } : action) }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		const request = input.request;
		input.request = async value => value.path.endsWith("/captain-turns") ? { status: "completed", result_ref: { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: "preview-2" } } : request(value);
		await executeScenarioActions(input);
		expect(confirmations).toEqual(["preview-2"]);
		expect(runs).toEqual([`/sessions/${sessionId}/graph-versions/version-preview-2/runs`]);
		expect(input.resolve_captain_graph_preview).not.toHaveBeenCalled();
	});
	it("settles an older pending Captain before registering the next synchronous Captain's revision", async () => {
		const { input, confirmations, runs } = revisingFixture();
		const original = input.scenario_input;
		const firstMessage = original.conversation.find(entry => entry.kind === "message" && entry.channel_id === "captain")!;
		const captainAction = original.scenario.actions.find(action => action.kind === "captain.prompt.submit")!;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario,
			graph_bindings: original.scenario.graph_bindings.map(binding => ({ ...binding, later_revision_sources: binding.later_revision_sources!.map(source => ({ ...source, turn_ordinal: 2, call_ordinal: 1 })) })),
			actions: original.scenario.actions.filter(action => action.action_id !== "waitCaptainCompleted").flatMap(action => action === captainAction ? [action, { ...captainAction, action_id: "captain-sync-update", message_entry_id: "message-captain-update", wait_for: { kind: "none" } }] : [action]),
		}), original.conversation.flatMap(entry => entry.entry_id === "response-revised-preview" ? [{ ...firstMessage, entry_id: "message-captain-update", turn_ordinal: 2 }, { ...entry, turn_ordinal: 2, call_ordinal: 1 }] : [entry]).map(entry => JSON.stringify(entry)).join("\n"));
		let submitted = 0;
		input.resolve_captain_graph_preview.mockImplementation(async () => ({ result_ref: { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: "preview-1" }, settled: submitted === 2 }));
		const request = input.request;
		input.request = async value => {
			if (value.path.endsWith("/captain-turns") && ++submitted === 2) return { status: "completed", result_ref: { kind: "graph_preview", graph_id: "owned-graph", graph_preview_id: "preview-2" } };
			return request(value);
		};
		await executeScenarioActions(input);
		expect(confirmations).toEqual(["preview-2"]);
		expect(runs).toEqual([`/sessions/${sessionId}/graph-versions/version-preview-2/runs`]);
	});
	it.each([false, true])("runs the exact already-published version after an async Captain wait=%s", async asyncCaptain => {
		const { input, calls } = fixture(asyncCaptain);
		const result = await executeScenarioActions(input);
		expect(result.graphs).toMatchObject([{ graph_id: "owned-graph", graph_preview_id: "owned-preview", graph_version_id: "published-version", flow_run_id: "page-run" }]);
		expect(calls.filter(call => call.startsWith("POST"))).toEqual(["POST /sessions", `POST /sessions/${sessionId}/captain-turns`, `POST /sessions/${sessionId}/graph-versions/published-version/runs`]);
		if (asyncCaptain) expect(input.resolve_captain_graph_preview).toHaveBeenCalled();
	});
	it("gates an independent preview-target Run after publication against the native graph client", async () => {
		const { input } = fixture(false);
		const previewOwner = { created_by_actor_id: "actor_captain", created_by_conversation_id: "conversation_captain", created_by_turn_id: "preview-source-turn" };
		const request = input.request;
		let expectedRun: Parameters<typeof assertReplayPageActionRequest>[0] | undefined;
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			if (!expectedRun) throw new Error("Native Run arrived before its expected request was resolved.");
			const method = init?.method;
			if (method !== "POST") throw new Error(`Unexpected native Run method: ${method}`);
			assertReplayPageActionRequest(expectedRun, { method, path: String(url), body: JSON.parse(String(init!.body)) });
			return Response.json({ status: "accepted", target_ref: { kind: "flow_run", flow_run_id: "page-run" } });
		});
		try {
			await executeScenarioActions({ ...input,
				request: async value => {
					const result = await request(value);
					return value.path.endsWith("/graph-previews/owned-preview") ? { ...result as object, ...previewOwner } : result;
				},
				execute_action_command: async command => {
					if (command.action.kind !== "graph.run.start") return command.execute(command.request);
					expect(command.action.target).toMatchObject({ ref: { type: "preview" } });
					expectedRun = command.request;
					return commandClient.runGraphVersion({ sessionId, graphId: "owned-graph", graphVersionId: "published-version", requestedBy: flowRunRequestedBy(previewOwner) });
				},
			});
			expect(fetch).toHaveBeenCalledOnce();
		} finally { fetch.mockRestore(); }
	});
	it("consumes only the first Run paired with a newly published preview", async () => {
		const { input } = fixture(false), original = input.scenario_input;
		input.scenario_input = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario,
			actions: original.scenario.actions.flatMap(action => action.kind === "graph.run.start" ? [action, { ...action, action_id: "independent-second-run", target: { ref: { type: "graph_version", scope: "current", graph_binding_id: original.scenario.graph_bindings[0]!.binding_id } } }] : [action]),
		}), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		const request = input.request, owners: unknown[] = [];
		await executeScenarioActions({ ...input, request: async value => {
			const result = await request(value);
			if (value.path.endsWith("/graph-previews/owned-preview")) return { ...result as object, confirmed_graph_version_id: undefined, created_by_conversation_id: "conversation_captain", created_by_turn_id: "source-turn" };
			if (value.path.endsWith("/graph-previews/confirm")) return { status: "completed", result_ref: { kind: "graph_version", graph_version_id: "published-version" } };
			if (value.path.endsWith("/runs")) owners.push((value.body as { payload: { requested_by: unknown } }).payload.requested_by);
			return result;
		} });
		expect(owners).toEqual([
			{ actor_id: "actor_captain", conversation_id: "conversation_captain" },
			{ actor_id: "actor_captain", conversation_id: "conversation_captain" },
		]);
	});
	it("restores the pending paired Run after an author action boundary", async () => {
		const { input } = fixture(false), request = input.request;
		let checkpoint: AuthorCheckpointActionState | undefined;
		const owners: unknown[] = [], restoredPlans: unknown[] = [];
		const resumedInput = { ...input, request: async (value: AppServerRequest) => {
			const result = await request(value);
			if (value.path.endsWith("/graph-previews/owned-preview")) return { ...result as object, confirmed_graph_version_id: undefined, created_by_conversation_id: "conversation_captain", created_by_turn_id: "source-turn" };
			if (value.path.endsWith("/graph-previews/confirm")) return { status: "completed", result_ref: { kind: "graph_version", graph_version_id: "published-version" } };
			if (value.path.endsWith("/runs")) { owners.push((value.body as { payload: { requested_by: unknown } }).payload.requested_by); restoredPlans.push(value.page_action_plan); }
			return result;
		} };
		await expect(executeScenarioActions({ ...resumedInput, checkpoint: { boundary: state => {
			if (!state.executed.includes("graph-confirm-01")) return;
			checkpoint = structuredClone(state);
			throw new Error("Park after confirmation");
		} } })).rejects.toThrow("Park after confirmation");
		expect(checkpoint).toBeDefined();
		await executeScenarioActions({ ...resumedInput, checkpoint: { restore: checkpoint!, boundary: () => {} } });
		expect(owners).toEqual([{ actor_id: "actor_captain", conversation_id: "conversation_captain" }]);
        expect(restoredPlans).toEqual([{ kind: "paired-run", source_action_id: "graph-confirm-01", restore_without_hold: true }]);
	});
 it("keeps the declared paired Run when a real confirmation races to already_applied", async () => {
  const { input } = fixture(false), request = input.request;
  let published = false;
  const plans: unknown[] = [];
  await executeScenarioActions({ ...input, request: async value => {
   const result = await request(value);
   if (value.path.endsWith("/graph-previews/owned-preview")) return { ...result as object, confirmed_graph_version_id: published ? "published-version" : undefined };
   if (value.path.endsWith("/confirm")) { published = true; plans.push(value.page_action_plan); }
   if (value.path.endsWith("/runs")) plans.push(value.page_action_plan);
   return result;
  } });
  expect(plans).toEqual([
   expect.objectContaining({ kind: "preview-confirm", run: expect.objectContaining({ action_id: "graph-run-01" }) }),
   { kind: "paired-run", source_action_id: "graph-confirm-01" },
  ]);
 });
	it("keeps an early async admission pending until its exact preview becomes available", async () => {
		const { input } = fixture(true);
		input.resolve_captain_graph_preview.mockResolvedValueOnce({ settled: false }).mockResolvedValueOnce({ settled: false });
        let navigated = false;
		const result = await executeScenarioActions({ ...input, before_action_boundary: async (action, state) => {
         if (action.kind !== "graph.preview.confirm") return;
         expect(state.graphs).toMatchObject([{ graph_id: "owned-graph", graph_preview_id: "owned-preview" }]);
         navigated = true;
        } });
        expect(navigated).toBe(true);
		expect(result.graphs[0]).toMatchObject({ graph_preview_id: "owned-preview", graph_version_id: "published-version" });
		expect(input.resolve_captain_graph_preview).toHaveBeenCalledTimes(3);
	});
	it.each(["unpublished", "version mismatch", "wrong graph"] as const)("rejects %s before dispatching page Run", async fault => {
		const { input, calls } = fixture(false, fault);
		await expect(executeScenarioActions(input)).rejects.toMatchObject({ code: "ACTION_REFERENCE_UNRESOLVED" });
		expect(calls.some(call => call.endsWith("/runs"))).toBe(false);
	});
});

describe("native admitted Captain result provenance without a listener", () => {
	it("resolves each real Captain Turn's Graph tool output after another Graph exists, and preserves a direct reply", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db, {
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			created_at: "2026-09-14T00:00:00.000Z",
		});
		const graph = createGraphFixtureBuilder()
			.start("start_1")
			.end("end_1")
			.edge("start_1-end_1", "start_1", "end_1")
			.build();
		let releaseFirst!: () => void;
		const firstBarrier = new Promise<void>((done) => {
			releaseFirst = done;
		});
		let calls = 0;
		const adapter = new (class extends FakeProviderAdapter {
			override async *stream(input: AdapterStreamInput) {
				const call = ++calls;
				if (call === 1) await firstBarrier;
				const events: FakeProviderEvent[] =
					call === 1 || call === 3
						? [
								{
									kind: "tool_call_completed",
									tool_call: {
										tool_call_id: `create-${call}`,
										tool_id: "tool:graph.create",
										arguments_json: graphSourceArgs({ name: `Exact Graph ${call}`, execution_profile: { rerun: "safe", recovery: "restart", reason: "No side effects." }, draft_graph: graph }),
									},
								},
							]
						: [{ kind: "text_delta", text: `Finished exact request ${call}.` }];
				yield* new FakeProviderAdapter({
					scripts: [{ script_id: `reply-${call}`, events }],
				}).stream(input);
			}
		})();
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
			sessionId,
			projectRoot: db.session.project_root,
			db,
			model: { provider_id: adapter.id, model_id: "captain-fixture" },
			graphGeneratorModel: {
				provider_id: adapter.id,
				model_id: "captain-fixture",
			},
			modelAdapters: [adapter],
		});
		const terminals: CaptainCommandTerminal[] = [];
		const submit = async (id: string) => {
			const response = await postCaptainUserMessageRoute(
				context,
				{ sessionId },
				{
					client_command_id: `normalized_${id}`,
					payload: {
						message_text: `Handle ${id}.`,
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
							turn_id: `requested_${id}`,
						},
					},
				},
				{ completion: "admitted" },
			);
			expect(response.body.status).toBe("accepted");
			expect(response.body).not.toHaveProperty("result_ref");
			releaseFirst();
			return waitForCaptainCommand({
				action_id: id,
				session_id: sessionId,
				admission: response.body as unknown as Record<string, unknown>,
				deadline: createActionDeadline({
					action_id: id,
					timeout_ms: 5_000,
				}),
				request: async ({ path }) => {
					const parts = path.split("/");
					if (parts[3] === "commands")
						return readCommandDetail(context, decodeURIComponent(parts[4]!));
					return readConversationTurnPage(
						context,
						"conversation_captain",
						decodeURIComponent(parts[6]!),
					);
				},
				retry_delay: () => new Promise((done) => setTimeout(done, 5)),
				resolve_terminal: (terminal) => {
					terminals.push(terminal);
					return resolveCaptainCommandTerminal({ db, terminal });
				},
			});
		};
		const first = await submit("first");
		const second = await submit("second");
		const direct = await submit("direct");
		const firstRef = first.result_ref as Record<string, string>;
		const secondRef = second.result_ref as Record<string, string>;
		expect(firstRef.kind).toBe("graph_preview");
		expect(secondRef.kind).toBe("graph_preview");
		expect(firstRef.graph_id).not.toBe(secondRef.graph_id);
		expect(
			await readGraphPreview(context, firstRef.graph_preview_id!),
		).toMatchObject({ status: "ok", graph_id: firstRef.graph_id });
		expect(
			await readGraphPreview(context, secondRef.graph_preview_id!),
		).toMatchObject({ status: "ok", graph_id: secondRef.graph_id });
		expect(
			resolveCaptainCommandTerminal({ db, terminal: terminals[0]! })
				.result_ref,
		).toEqual(firstRef);
		expect(direct.result_ref).toEqual({
			kind: "conversation_turn",
			session_id: sessionId,
			conversation_id: "conversation_captain",
			turn_id: terminals[2]!.turn.turn_id,
		});
		expect(calls).toBe(5);
		const mismatched = structuredClone(terminals[0]!);
		mismatched.turn.turn.items = terminals[1]!.turn.turn.items;
		expect(() =>
			resolveCaptainCommandTerminal({ db, terminal: mismatched }),
		).toThrow("not owned by the exact submitted Turn");
	});
});
