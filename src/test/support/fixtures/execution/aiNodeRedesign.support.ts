import { expect } from "vitest";
import { createAINodeExecutionServices } from "../../../../execution";
import type { DraftGraph } from "../../../../graph";
import { type AdapterStreamInput, type ModelRequest, type ModelStreamEvent, type ModelToolCall, type ModelProviderRef } from "../../../../model";
import { FakeProviderAdapter } from "../../fakes/modelProviderFake";
import { ensureCaptainActorConversation } from "../../../../storage";
import { createDeterministicIdSource } from "../..";
import { persistCompiledGraph } from "../../harnesses/flowHarness";
import { openTempSessionDb } from "../../storage/tempSessionDbHooks";
import { environmentRequestObserver } from "../../../tooling/turnRuntime/requestCaptureEnvironment";

/** A completion text, one tool call, several tool calls in one response, or a plain reply that leaves the node waiting. */
type RedesignAnswer = string | ModelToolCall | ModelToolCall[] | { plain_text: string };

/** Each response is authored against the request actually dispatched by the runtime. */
class RedesignAdapter extends FakeProviderAdapter {
	private readonly observeRequest = environmentRequestObserver("RedesignAdapter");
	readonly requests: ModelRequest[] = [];
	constructor(private readonly answer: (request: ModelRequest, ordinal: number) => RedesignAnswer | Promise<RedesignAnswer>) {
		super({ id: "redesign-test" });
	}
	capabilities(selection: ModelProviderRef) {
		return { ...super.capabilities(selection) };
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.observeRequest?.(input);
		this.requests.push(input.request);
		if (this.requests.length > 30) throw new Error("Redesign fixture exceeded 30 authored model responses");
		const answer = await this.answer(input.request, this.requests.length);
		if (input.cancellation?.aborted) {
			const code = input.cancellation.reason === "cancelled" ? "cancelled" : "interrupted";
			yield { kind: "failed", error: { code, message: `Authored provider call ${code}.`, retryable: false } };
			return;
		}
		// A request with tool_choice "none" (a compaction) can only be answered with text;
		// { plain_text } is a node reply that does not complete, so the node waits for the user.
		if (Array.isArray(answer)) {
			for (const call of answer) yield { kind: "tool_call_completed", tool_call: call };
			yield { kind: "completed", response: { status: "completed", tool_calls: answer, stop_reason: "tool_calls" } };
			return;
		}
		const text = typeof answer === "string" ? answer : "plain_text" in answer ? answer.plain_text : undefined;
		const call = typeof answer === "string" && input.request.provenance.node_run_id && input.request.tool_choice !== "none"
			? { tool_call_id: `complete_${this.requests.length}`, tool_id: "tool:ai_node.complete", arguments_json: { text: answer } }
			: text === undefined ? answer as ModelToolCall : undefined;
		if (call) yield { kind: "tool_call_completed", tool_call: call };
		else yield { kind: "text_delta", text: text as string };
		yield { kind: "completed", response: call
			? { status: "completed", tool_calls: [call], stop_reason: "tool_calls" }
			: { status: "completed", assistant_text: text as string, stop_reason: "stop" } };
	}
}

export async function redesignFixture(
	draft: DraftGraph,
	answer: ConstructorParameters<typeof RedesignAdapter>[0] = () => "done",
	options: Partial<Parameters<typeof createAINodeExecutionServices>[0]> = {},
) {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db);
	await persistCompiledGraph(db, "redesign_snapshot", draft, {
		teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } },
	});
	const adapter = new RedesignAdapter(answer);
	const services = createAINodeExecutionServices({ teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }), ...options, db, adapter,
		ids: createDeterministicIdSource("redesign"), model: { provider_id: adapter.id, model_id: "test" } });
	let round = 0;
	const start = () => services.flowRunService.startGraphVersionRun({
		graphVersionId: "redesign_snapshot", clientCommandId: `redesign_run_${++round}`, requestedBy: { actorId: "actor_captain" },
	});
	const run = async () => {
		const started = await start();
		const result = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		// A failed Flow says why: the failure record in its terminal event is part of the message.
		const why = () => JSON.stringify({ nodes: db.sqlite.prepare("SELECT graph_node_id,status,error_json FROM node_runs WHERE flow_run_id=?").all(started.flowRunId), terminal: db.sqlite.prepare("SELECT payload_json FROM events WHERE event_type='flow_run.terminal' AND subject_id=?").all(started.flowRunId) });
		expect(result.terminalStatus, why()).toBe("succeeded");
		await services.agentRuntime.waitForIdle();
		return started.flowRunId;
	};
	return { db, adapter, services, start, run };
}

/** What the model reads: every item's text and the arguments of the calls in its history (a node result is one). */
export function requestText(request: ModelRequest | undefined): string {
	return request?.input.map((item) => item.tool_result?.toolArguments === undefined ? item.text : `${item.text}\n${JSON.stringify(item.tool_result.toolArguments)}`).join("\n") ?? "";
}
