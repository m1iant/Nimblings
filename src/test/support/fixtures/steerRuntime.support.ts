import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute, type AppServerContext, type CreateProviderBackedCaptainGraphGeneratorAppServerContextInput } from "../../../server";
import { type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../model";
import { FakeProviderAdapter } from "../fakes/modelProviderFake";
import { imageEncoder } from "../../../model/modelInputImages";
import type { SessionDbHandle } from "../../../storage";
import type { TransportConversationInput } from "../../../core/contracts/conversationInput";
import { submitTurnSteerCommand } from "../../../storage/conversations/turnSteerFactOwner";
import { createDeterministicIdSource } from "..";
import { environmentRequestObserver } from "../../tooling/turnRuntime/requestCaptureEnvironment";

export function steerGate() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => { release = resolve; });
	return { promise, release };
}
export async function* steerText(text: string): AsyncIterable<ModelStreamEvent> {
	yield { kind: "text_delta", text };
	yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
}
export class SteerAdapter extends FakeProviderAdapter {
	private readonly observeRequest = environmentRequestObserver("SteerAdapter");
	readonly requests: ModelRequest[] = [];
	readonly images: string[][] = [];
	private readonly requestWaiters: Array<{ count: number; resolve: () => void }> = [];
	constructor(private readonly response: (input: AdapterStreamInput, ordinal: number) => AsyncIterable<ModelStreamEvent>) {
		super({ id: "steer-runtime", imageInput: true });
	}
	onRequests(count: number, resolve: () => void) {
		this.requestWaiters.push({ count, resolve });
	}
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.observeRequest?.(input);
		this.requests.push(input.request);
		for (const waiter of this.requestWaiters.filter((item) => this.requests.length >= item.count)) waiter.resolve();
		this.images.push(input.request.input.flatMap((item) => (item.content ?? []).flatMap((part) => part.type === "image" ? [imageEncoder(input)(part)] : [])));
		yield* this.response(input, this.requests.length);
	}
}
/**
 * Resolves when the adapter has received `count` requests. It waits for that event instead of polling against a short
 * deadline, so a slow host only slows the test down; the test's own timeout bounds it. Pass `ended` (for example the
 * Flow kick) to fail with its outcome when it finishes before the request ever arrives.
 */
export function steerWaitForRequests(adapter: SteerAdapter, count: number, ended?: Promise<unknown>): Promise<void> {
	if (adapter.requests.length >= count) return Promise.resolve();
	const arrived = new Promise<void>((resolve) => adapter.onRequests(count, resolve));
	if (!ended) return arrived;
	return Promise.race([arrived, ended.then((outcome) => {
		if (adapter.requests.length >= count) return;
		throw new Error(`Run ended with ${adapter.requests.length} of ${count} expected model requests: ${JSON.stringify(outcome)}`);
	})]);
}
/**
 * Waits for a stored fact that has no event to wait on. It checks until the fact holds and is bounded only by the test's own
 * timeout, never by a short window of its own, so a busy host cannot fail it while the fact is still coming. It does not wait for
 * what can no longer happen: it fails at once, with what it saw, when `impossible` calls the observed state one that can never become
 * the expected one (a terminal state that is another), or when `ended` (the run the fact depends on) has finished and the state is
 * still not the expected one after one last look.
 */
export async function steerWaitForState<T>(
	read: () => T | Promise<T>,
	expected: T,
	options: { ended?: Promise<unknown>; impossible?: (actual: T) => string | undefined } = {},
): Promise<void> {
	const want = JSON.stringify(expected);
	let endedOutcome: { value: unknown } | undefined;
	void options.ended?.then(
		(value) => { endedOutcome = { value }; },
		(error: unknown) => { endedOutcome = { value: error instanceof Error ? error.message : error }; },
	);
	const fail = (why: string, actual: T) => new Error(`${why}: the state is ${JSON.stringify(actual)}, expected ${want}.`);
	for (;;) {
		const finished = endedOutcome;
		const actual = await read();
		if (JSON.stringify(actual) === want) return;
		const impossible = options.impossible?.(actual);
		if (impossible) throw fail(impossible, actual);
		// The run had ended before this look and the look still does not show the state: nothing is going to bring it.
		if (finished) throw fail(`The run ended (${JSON.stringify(finished.value)}) without the state arriving`, actual);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
export async function steerCaptainContext(db: SessionDbHandle, adapter: SteerAdapter, options: Partial<CreateProviderBackedCaptainGraphGeneratorAppServerContextInput> = {}) {
	await ensureCaptainSessionFacts(db, undefined, undefined);
	return createProviderBackedCaptainGraphGeneratorAppServerContext({ db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`steer-${db.session.session_id}-${adapter.requests.length}`),
		model: { provider_id: adapter.id, model_id: "image-model" }, graphGeneratorModel: { provider_id: adapter.id, model_id: "image-model" },
		modelAdapters: [adapter], ...options });
}
export function steerSend(ctx: AppServerContext, clientId: string, text: string) {
	return postCaptainUserMessageRoute(ctx, { sessionId: ctx.sessionId }, { client_command_id: clientId,
		payload: { message_text: text, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
}
export function admitSteer(db: SessionDbHandle, turnId: string, clientId: string, input: string | TransportConversationInput) {
	const turn = db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turnId) as { conversation_id: string };
	const result = submitTurnSteerCommand(db, { client_command_id: clientId, conversation_id: turn.conversation_id, expected_turn_id: turnId,
		input_content: typeof input === "string" ? { parts: [{ type: "text", text: input }] } : input }, { modelBackedRuntime: true });
	if (result.kind !== "accepted") throw new Error(`Steer not accepted: ${JSON.stringify(result)}`);
	return result.command;
}
