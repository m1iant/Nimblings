import {
	type AdapterStreamInput,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelStreamEvent,
} from "../../../../model";
import { FakeProviderAdapter } from "../../fakes/modelProviderFake";
import type { KeepReply, KeepRequest, KeepScript } from "./asyncKeepWorld.support";
import { environmentRequestObserver } from "../../../tooling/turnRuntime/requestCaptureEnvironment";

/**
 * The scripted provider of the restart tests. Same request and reply shapes as the async-keep world's adapter, but this module
 * does not import vitest (directly or through the temp-database hooks), because the restart child process loads it outside a
 * test run. `onRequest` lets a scenario act at the exact moment a request reaches the provider (for example kill the host while
 * that model call is in flight) before the reply is produced.
 */
export class RestartModelAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: KeepRequest[] = [];
	private readonly delegate = new FakeProviderAdapter();
	private readonly counts = new Map<string | undefined, number>();
	constructor(private readonly script: KeepScript, private readonly onRequest?: (call: KeepRequest) => void | Promise<void>, private readonly observeRequest = environmentRequestObserver("RestartModelAdapter")) {}
	capabilities(model: ModelProviderRef) { return this.delegate.capabilities(model); }

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.observeRequest?.(input);
		const request = structuredClone(input.request);
		const turnId = request.provenance?.turn_id;
		const turnRequest = (this.counts.get(turnId) ?? 0) + 1;
		this.counts.set(turnId, turnRequest);
		const call: KeepRequest = {
			index: this.requests.length, turnId, actorId: request.provenance?.actor_id, turnRequest, request, cancellation: input.cancellation,
		};
		this.requests.push(call);
		await this.onRequest?.(call);
		yield* replyEvents(await this.script(call));
	}
}

function* replyEvents(reply: KeepReply): Iterable<ModelStreamEvent> {
	if ("events" in reply) {
		yield* reply.events;
	} else if ("fail" in reply) {
		yield { kind: "failed", error: { ...reply.fail, retryable: false } };
	} else if ("text" in reply) {
		yield { kind: "text_delta", text: reply.text };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	} else {
		for (const toolCall of reply.tools) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: reply.tools } };
	}
}

export function requestText(call: KeepRequest): string {
	return call.request.input.map((item) => item.text ?? "").join("\n");
}
