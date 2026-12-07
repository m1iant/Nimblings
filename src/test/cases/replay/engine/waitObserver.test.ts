import { describe, expect, it } from "vitest";

import type { WebUIWaitFor } from "../../../tooling/replay/webuiActionSchema";
import {
	PUBLIC_READ_POLL_INTERVAL_MS,
	normalizedInputAnswer,
	captureWaitObservation,
	claimActionTimeoutCapture,
	claimActionWaitInterruption,
	createActionDeadline,
	runWithinActionDeadline,
	waitForObservation,
} from "../../../tooling/replay/engine/waitObserver";

const state = {
	session_id: "session_waits",
	graphs: [
		{
			binding_id: "graph-primary",
			graph_id: "graph_waits",
			graph_preview_id: "preview_waits",
			graph_version_id: "version_waits",
			flow_run_id: "flow_waits",
		},
	],
};
const graphBindingId = "graph-primary";

function statusSession(status: string | null) {
	return {
		status: "ok", kind: "session", session_id: state.session_id,
		active_flow_run_ids: status ? ["flow_waits"] : [],
		active_flow_runs: status ? [{
			flow_run_id: "flow_waits", graph_id: "graph_waits", status,
		}] : [],
	};
}

describe("REPLAY-002 normalized public wait observer", () => {
	it.each([
		"active", "terminal", "other-flow", "wrong-session", "wrong-graph",
		"missing-entry", "orphan-entry", "duplicate-entry", "duplicate-id",
		"unavailable", "read-error", "terminal-wrong-flow", "terminal-wrong-graph",
	] as const)("projects only the exact Flow status from public DTOs: %s", async (variant) => {
		const paths: string[] = [];
		const terminal = variant === "terminal" || variant === "other-flow" || variant.startsWith("terminal-");
		const page = statusSession(terminal ? null : "waiting_input");
		if (variant === "wrong-session") page.session_id = "session_other";
		if (variant === "wrong-graph") page.active_flow_runs = page.active_flow_runs.map((flowRun) => ({ ...flowRun, graph_id: "graph_other" }));
		if (variant === "missing-entry") page.active_flow_runs = [];
		if (variant === "orphan-entry") page.active_flow_run_ids = [];
		if (variant === "duplicate-entry") page.active_flow_runs.push(...page.active_flow_runs);
		if (variant === "duplicate-id") page.active_flow_run_ids.push("flow_waits");
		if (variant === "other-flow") {
			page.active_flow_run_ids = ["flow_other"];
			page.active_flow_runs = [{ flow_run_id: "flow_other", graph_id: "graph_other", status: "waiting_input" }];
		}
		const observation = await captureWaitObservation({
			wait_for: { kind: "flow.status", flow_run: {
				type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId,
			}, status: "waiting_input" }, state,
			request: async ({ path }) => {
				paths.push(path);
				if (variant === "read-error") throw new Error("temporarily unavailable");
				if (variant === "unavailable") return { status: "not_found" };
				return path === "/sessions/session_waits" ? page : {
					status: "ok", kind: "flow_run", session_id: "session_waits",
					graph_id: variant === "terminal-wrong-graph" ? "graph_other" : "graph_waits",
					flow_run_id: variant === "terminal-wrong-flow" ? "flow_other" : "flow_waits",
					flow_status: "succeeded",
					get graph() { throw new Error("Status polling must not serialize Graph source."); },
					get last_event_seq() { throw new Error("Status polling must not scan timeline data."); },
				};
			},
		});
		expect(paths).toEqual(["/sessions/session_waits", ...(terminal ? ["/sessions/session_waits/flow-runs/flow_waits"] : [])]);
		const available = variant === "active" || variant === "terminal" || variant === "other-flow";
		expect(observation).toMatchObject({
			available, business_identity: available ? "flow_waits" : null,
			flow_status: available ? terminal ? "succeeded" : "waiting_input" : null,
			event_seq: null,
		});
		expect(observation.fingerprint !== null).toBe(available);
	});

	it.each(["pending", "appears", "ambiguous", "wrong-owner", "missing-turn", "late", "never"] as const)(
		"observes pending Input through the current Turn DTO: %s", async (variant) => {
			const paths: string[] = [];
			let conversationReads = 0;
			let now = 0;
			const deadline = createActionDeadline({
				action_id: "pending-input-dto", timeout_ms: 100, monotonic_now: () => now,
			});
			const owner = { kind: "default_ai_node", discriminator: "actor_default_ai_node" };
			const conversationPath = "/sessions/session_waits/conversations/conversation_waits?node_run_id=node_waits&graph_node_id=build";
			const execution = waitForObservation({
				action_id: "pending-input-dto", timeout_ms: 100, deadline, state,
				wait_for: { kind: "business_ref.available", reference: {
					type: "pending_input", scope: "for_node", node: {
						type: "graph_node", scope: "named", graph_binding_id: graphBindingId, name: "build",
					},
				} },
				retry_delay: async () => {},
				request: async ({ path, signal }) => {
					paths.push(path);
					expect(signal).toBe(deadline.abort_controller.signal);
					if (path === "/sessions/session_waits/flow-runs/flow_waits") return {
						status: "ok", kind: "flow_run", session_id: "session_waits",
						graph_id: "graph_waits", flow_run_id: "flow_waits", flow_status: "waiting_input",
						nodes: [{
							graph_node_id: "build", node_run_id: "node_waits",
							ai_node_runtime: { conversation_id: "conversation_waits", turn_id: "turn_current" },
						}],
					};
					expect(path).toBe(conversationPath);
					conversationReads += 1;
					if (variant === "never") return new Promise(() => {});
					if (variant === "late") now = 101;
					const input = (id: string) => ({ kind: "input_request", input_request_id: id, tool_invocation_id: `tool_${id}`, status: "pending" });
					return {
						status: "ok", kind: "conversation", session_id: "session_waits", conversation_id: "conversation_waits",
						conversation: { conversation_id: "conversation_waits", owner },
						recent_turns: [{
							turn_id: "turn_stale", conversation_id: "conversation_waits", node_run_id: "node_waits",
							actor: owner, dependencies: [input("input_stale")],
						}, {
							turn_id: variant === "missing-turn" ? "turn_other" : "turn_current",
							conversation_id: "conversation_waits", node_run_id: variant === "wrong-owner" ? "node_other" : "node_waits",
							actor: owner, dependencies: variant === "appears" && conversationReads === 1 ? [] : [
								input("input_current"), ...(variant === "ambiguous" ? [input("input_second")] : []),
							],
						}],
						pending_input_requests: ["input_stale", "input_current"].map((id) => ({
							input_request_id: id, status: "pending", source_kind: "conversation", has_answer: false,
						})),
					};
				},
			});
			if (variant === "ambiguous" || variant === "wrong-owner" || variant === "missing-turn") {
				await expect(execution).rejects.toMatchObject({ code: "ACTION_REFERENCE_UNRESOLVED" });
			} else if (variant === "late" || variant === "never") {
				await expect(execution).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
			} else {
				await expect(execution).resolves.toMatchObject({
					status: "satisfied", business_identity: "input_current", request_path: conversationPath,
					attempt_count: variant === "appears" ? 2 : 1,
				});
			}
			expect(conversationReads).toBe(variant === "appears" ? 2 : 1);
			expect(paths).toHaveLength(conversationReads * 2);
		},
	);

	it("backs off repeated public reads without changing the bounded result", async () => {
		const retryDelays: number[] = [];
		let requestCount = 0;
		const evidence = await waitForObservation({
			action_id: "bounded-public-read-cadence",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "waiting_input",
			},
			timeout_ms: 1_000,
			state,
			request: async () => {
				requestCount += 1;
				return statusSession(requestCount === 1 ? "running" : "waiting_input");
			},
			retry_delay: async (milliseconds) => {
				retryDelays.push(milliseconds);
			},
		});

		expect(retryDelays).toEqual([PUBLIC_READ_POLL_INTERVAL_MS]);
		expect(evidence).toMatchObject({
			status: "satisfied",
			wait_kind: "flow.status",
			attempt_count: 2,
			observed_status: "waiting_input",
		});
	});

	it("rejects a valid DTO that arrives after the one absolute action deadline", async () => {
		let now = 0;
		await expect(waitForObservation({
			action_id: "late-valid-dto",
			wait_for: {
				kind: "business_ref.available",
				reference: { type: "session", scope: "current" },
			},
			timeout_ms: 10,
			state,
			monotonic_now: () => now,
			request: async () => {
				now = 11;
				return {
					status: "ok",
					kind: "session",
					session_id: "session_waits",
				};
			},
		})).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
	});

	it("times out a never-settling public DTO request instead of hanging", async () => {
		const wait = waitForObservation({
			action_id: "never-settling-dto",
			wait_for: {
				kind: "business_ref.available",
				reference: { type: "session", scope: "current" },
			},
			timeout_ms: 10,
			state,
			request: () => new Promise<never>(() => undefined),
		});
		await expect(Promise.race([
			wait,
			new Promise((_, reject) => setTimeout(
				() => reject(new Error("observer remained hung")),
				100,
			)),
		])).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
	});

	it("issues one opaque capture only for the exact bound wait timeout", async () => {
		let monotonicNow = 0;
		const token = Object.freeze({ exact: "predeadline-candidate" });
		let capturedContext: unknown;
		const deadline = createActionDeadline({
			action_id: "exact-flow-timeout",
			timeout_ms: 10,
			monotonic_now: () => monotonicNow,
			wall_clock_now: () => 1_000,
		});
		const waiting = waitForObservation({
			action_id: "exact-flow-timeout",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "failed",
			},
			timeout_ms: 10,
			state,
			deadline,
			capture_action_timeout(context) {
				capturedContext = context;
				return token;
			},
			request: async () => {
				monotonicNow = 10;
				return {
					status: "ok",
					kind: "flow_run",
					session_id: state.session_id,
					graph_id: state.graphs[0]!.graph_id,
					flow_run_id: state.graphs[0]!.flow_run_id,
					flow_status: "running",
				};
			},
		});
		const error = await waiting.catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
		expect(capturedContext).toEqual({
			action_id: "exact-flow-timeout",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "failed",
			},
			state,
			wall_started_at_ms: 1_000,
			wall_expires_at_ms: 1_010,
		});
		expect(claimActionTimeoutCapture(error)).toBe(token);
		expect(claimActionTimeoutCapture(error)).toBeUndefined();
		expect(
			claimActionTimeoutCapture({
				code: "ACTION_WAIT_TIMEOUT",
			}),
		).toBeUndefined();
	});

	it("interrupts and joins an in-flight public poll with one opaque value", async () => {
		const interruption = Object.freeze({ kind: "authenticated-missing" });
		let pollAborted = false;
		const error = await waitForObservation({
			action_id: "interrupt-running-flow",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "succeeded",
			},
			timeout_ms: 1_000,
			state,
			wait_for_action_interruption: async () => interruption,
			request: ({ signal }) => new Promise((ignoredResolve, reject) => {
				signal?.addEventListener("abort", () => {
					pollAborted = true;
					reject(signal.reason);
				}, { once: true });
			}),
		}).catch((caught: unknown) => caught);

		expect(pollAborted).toBe(true);
		expect(claimActionWaitInterruption(error)).toBe(interruption);
		expect(claimActionWaitInterruption(error)).toBeUndefined();
	});

	it("interrupts a poll when the opaque value arrives after the read starts", async () => {
		const interruption = Object.freeze({ kind: "during-poll" });
		let release!: (value: unknown) => void;
		const pendingInterruption = new Promise<unknown>((resolve) => {
			release = resolve;
		});
		let markPollStarted!: () => void;
		const pollStarted = new Promise<void>((resolve) => {
			markPollStarted = resolve;
		});
		let pollAborted = false;
		const waiting = waitForObservation({
			action_id: "interrupt-during-poll",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "succeeded",
			},
			timeout_ms: 1_000,
			state,
			wait_for_action_interruption: () => pendingInterruption,
			request: ({ signal }) => new Promise((ignoredResolve, reject) => {
				markPollStarted();
				signal?.addEventListener("abort", () => {
					pollAborted = true;
					reject(signal.reason);
				}, { once: true });
			}),
		});

		await pollStarted;
		release(interruption);
		const error = await waiting.catch((caught: unknown) => caught);
		expect(pollAborted).toBe(true);
		expect(claimActionWaitInterruption(error)).toBe(interruption);
	});

	it("gives an exact public wait success priority over a same-cycle interruption", async () => {
		const evidence = await waitForObservation({
			action_id: "success-before-interruption",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "waiting_input",
			},
			timeout_ms: 1_000,
			state,
			wait_for_action_interruption: async () => Object.freeze({ ignored: true }),
			request: async () => statusSession("waiting_input"),
		});

		expect(evidence).toMatchObject({
			status: "satisfied",
			observed_status: "waiting_input",
			attempt_count: 1,
		});
	});

	it("preserves the real timeout when no interruption is recorded", async () => {
		await expect(waitForObservation({
			action_id: "interruptible-real-timeout",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "succeeded",
			},
			timeout_ms: 10,
			state,
			wait_for_action_interruption: (ignoredContext, signal) =>
				new Promise((ignoredResolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
			request: async () => ({
				status: "ok",
				kind: "flow_run",
				session_id: state.session_id,
				graph_id: state.graphs[0]!.graph_id,
				flow_run_id: state.graphs[0]!.flow_run_id,
				flow_status: "failed",
			}),
		})).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
	});

	it("rejects timeout-context rebinding on one issued action deadline", async () => {
		const deadline = createActionDeadline({
			action_id: "one-bound-context",
			timeout_ms: 100,
		});
		await waitForObservation({
			action_id: "one-bound-context",
			wait_for: { kind: "none" },
			timeout_ms: 100,
			state,
			deadline,
			capture_action_timeout: () => undefined,
			request: async () => ({}),
		});
		await expect(
			waitForObservation({
				action_id: "one-bound-context",
				wait_for: { kind: "none" },
				timeout_ms: 100,
				state,
				deadline,
				capture_action_timeout: () => undefined,
				request: async () => ({}),
			}),
		).rejects.toThrow(/timeout context was rebound/i);
	});

	it("seals a satisfied wait so a later lifecycle timeout cannot capture it", async () => {
		let monotonicNow = 0;
		let captureCalls = 0;
		const deadline = createActionDeadline({
			action_id: "satisfied-before-lifecycle",
			timeout_ms: 10,
			monotonic_now: () => monotonicNow,
		});
		await waitForObservation({
			action_id: "satisfied-before-lifecycle",
			wait_for: { kind: "none" },
			timeout_ms: 10,
			state,
			deadline,
			capture_action_timeout() {
				captureCalls += 1;
				return Object.freeze({ should_not_be_captured: true });
			},
			request: async () => ({}),
		});

		monotonicNow = 10;
		const error = await runWithinActionDeadline(
			deadline,
			async () => undefined,
		).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
		expect(captureCalls).toBe(0);
		expect(claimActionTimeoutCapture(error)).toBeUndefined();
	});

	it("times out delayed and never-settling browser visual callbacks", async () => {
		let now = 0;
		await expect(waitForObservation({
			action_id: "late-visual",
			wait_for: {
				kind: "ui.visible",
				reference: { type: "session", scope: "current" },
			},
			timeout_ms: 10,
			state,
			request: async () => ({}),
			monotonic_now: () => now,
			execute_visual_wait: async () => {
				now = 11;
			},
		})).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });

		const never = waitForObservation({
			action_id: "never-visual",
			wait_for: {
				kind: "ui.hidden",
				reference: { type: "session", scope: "current" },
			},
			timeout_ms: 10,
			state,
			request: async () => ({}),
			execute_visual_wait: () => new Promise<never>(() => undefined),
		});
		await expect(Promise.race([
			never,
			new Promise((_, reject) => setTimeout(
				() => reject(new Error("visual callback remained hung")),
				100,
			)),
		])).rejects.toMatchObject({ code: "ACTION_WAIT_TIMEOUT" });
	});

	it("detects a changed read model from bounded public-DTO fingerprints", async () => {
		let eventSeq = 4;
		const request = async () => ({
			status: "ok",
			kind: "session",
			session_id: "session_waits",
			session_status: "open",
			last_event_seq: eventSeq,
		});
		const waitFor: WebUIWaitFor = {
			kind: "read_model.changed",
			reference: { type: "session", scope: "current" },
		};
		const baseline = await captureWaitObservation({
			wait_for: waitFor,
			state,
			request,
		});
		eventSeq = 5;
		const evidence = await waitForObservation({
			action_id: "read-change",
			wait_for: waitFor,
			timeout_ms: 100,
			state,
			request,
			baseline,
		});
		expect(evidence).toMatchObject({
			status: "satisfied",
			wait_kind: "read_model.changed",
			request_path: "/sessions/session_waits",
			observed_event_seq: 5,
		});
		expect(evidence.observation_fingerprint).not.toBe(baseline.fingerprint);
	});

	it("checks event and Flow status against the exact last-started FlowRun DTO", async () => {
		const paths: string[] = [];
		const request = async (request: { path: string }) => {
			paths.push(request.path);
			if (request.path === "/sessions/session_waits") return statusSession(null);
			return {
				status: "ok",
				kind: "flow_run",
				session_id: "session_waits",
				graph_id: "graph_waits",
				flow_run_id: "flow_waits",
				graph_version_id: "version_waits",
				flow_status: "succeeded",
				last_event_seq: 23,
			};
		};
		const eventEvidence = await waitForObservation({
			action_id: "event-wait",
			wait_for: {
				kind: "event_seq.at_least",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				value: 23,
			},
			timeout_ms: 100,
			state,
			request,
		});
		const statusEvidence = await waitForObservation({
			action_id: "status-wait",
			wait_for: {
				kind: "flow.status",
				flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: graphBindingId },
				status: "succeeded",
			},
			timeout_ms: 100,
			state,
			request,
		});
		expect(paths).toEqual([
			"/sessions/session_waits/flow-runs/flow_waits",
			"/sessions/session_waits",
			"/sessions/session_waits/flow-runs/flow_waits",
		]);
		expect(eventEvidence.observed_event_seq).toBe(23);
		expect(statusEvidence.observed_status).toBe("succeeded");
	});

	it("keeps graph-node status observations scoped to the current Session and FlowRun", async () => {
		const evidence = await waitForObservation({
			action_id: "operation-wait",
			wait_for: {
				kind: "business_ref.available",
				reference: {
					type: "operation",
					scope: "for_node",
					node: { type: "graph_node", scope: "named", graph_binding_id: graphBindingId, name: "build" },
					operation_kind: "shell",
				},
			},
			timeout_ms: 100,
			state,
			request: async ({ path }) => {
				expect(path).toBe("/sessions/session_waits/flow-runs/flow_waits");
				return {
					status: "ok",
					kind: "flow_run",
					session_id: "session_waits",
					graph_id: "graph_waits",
					flow_run_id: "flow_waits",
					flow_status: "running",
					last_event_seq: 9,
					recent_operations: [{
						operation_id: "operation_build",
						operation_kind: "shell",
						graph_node_id: "build",
					}],
				};
			},
		});
		expect(evidence).toMatchObject({
			status: "satisfied",
			business_identity: "operation_build",
		});
	});
});

describe("Scenario Input answers", () => {
	const question = {
		id: "report_focus",
		header: "Report lead",
		question: "Which should lead the report?",
		options: [
			{ label: "Visual fidelity (Recommended)", description: "Lead with the preserved visuals." },
			{ label: "Runtime correctness", description: "Lead with Replay evidence." },
		],
	};

	it("sends a prompt answer as the user's text", () => {
		expect(normalizedInputAnswer(undefined, "Use the dark theme.")).toBe("Use the dark theme.");
		expect(normalizedInputAnswer([], "Use the dark theme.")).toBe("Use the dark theme.");
	});

	it("picks the option whose label is the text, like the questionnaire form", () => {
		expect(normalizedInputAnswer([question], "Runtime correctness")).toEqual({
			answers: { report_focus: { answers: ["Runtime correctness"] } },
		});
	});

	it("writes any other text under Other", () => {
		expect(normalizedInputAnswer([question], "For developers; lead with fidelity.")).toEqual({
			answers: { report_focus: { answers: ["For developers; lead with fidelity."] } },
		});
	});

	it("refuses one message for several questions", () => {
		expect(() => normalizedInputAnswer([question, { ...question, id: "second" }], "Runtime correctness"))
			.toThrow("asks 2 questions");
	});
});
