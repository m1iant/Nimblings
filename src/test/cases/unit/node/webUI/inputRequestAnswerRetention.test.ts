import { afterEach, describe, expect, it, vi } from "vitest";
import { commandResultDTOSchema, INPUT_REQUEST_ANSWER_MAX_BYTES, INPUT_REQUEST_ANSWER_MAX_DEPTH, parseInputRequestAnswerDraft, type JsonValue } from "../../../../../core";
import { executeInputAction, type InputActionState } from "../../../../../webUI/conversations/input/conversationInputAction";
import { inputStateKey } from "../../../../../webUI/conversations/input/conversationInputProvider";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import { prepareInputRequestAnswer, submitPreparedConversationCommand } from "../../../../../webUI/conversations/input/conversationInputTransport";

const context = { sessionId: "session_answer", clientCommandId: "client_exact_answer", requestedBy: { actor_id: "actor_captain" } };
const accepted = commandResultDTOSchema.parse({ status: "accepted", command_id: "command_answer", command_type: "input_request.answer" });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("retained InputRequest answers", () => {
	it("retains the exact answer wire and command after an unknown receipt and editor remount", async () => {
		vi.useFakeTimers();
		const store = new ConversationInputStore();
		const scope = inputStateKey(context.sessionId, "input-answer", "request_exact");
		const draft = store.cell(scope, () => "First exact answer");
		const state = store.cell<InputActionState>(`action:${scope}`, () => ({ busy: false }));
		const snapshot = draft.get();
		const answer = { values: Array.from({ length: 200 }, (_, index) => index), text: snapshot.value };
		const command = prepareInputRequestAnswer(context, { inputRequestId: "request_exact", answer });
		const fetcher = vi.fn(async (ignoredUrl: RequestInfo | URL, ignoredInit?: RequestInit) => new Response(JSON.stringify(accepted)));
		fetcher.mockRejectedValueOnce(new TypeError("Connection lost"));
		vi.stubGlobal("fetch", fetcher);
		await executeInputAction(state, { command, onAccepted: () => { draft.clearIfRevision(snapshot.revision, ""); } }, submitPreparedConversationCommand);
		expect(state.get().value.feedback).toMatchObject({ error: true, retry: true });
		expect(draft.get().value).toBe("First exact answer");
		answer.text = "Caller changed object";
		answer.values.push(999);
		// A newly mounted editor resolves the same page-owned cells.
		const remounted = store.cell(scope, () => "");
		expect(remounted).toBe(draft);
		remounted.set("Newer text from another view");
		const pending = store.cell<InputActionState>(`action:${scope}`, () => ({ busy: false })).get().value.pending;
		if (!pending) throw new Error("Missing retained submission");
		expect(pending.command).toBe(command);
		await executeInputAction(state, pending, submitPreparedConversationCommand);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(fetcher.mock.calls[0]?.[0]).toBe("/sessions/session_answer/input-requests/request_exact/answer");
		expect(fetcher.mock.calls[0]?.[1]?.body).toBe(fetcher.mock.calls[1]?.[1]?.body);
		expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({ client_command_id: context.clientCommandId, payload: { answer: { text: "First exact answer", values: Array.from({ length: 200 }, (_, index) => index) } } });
		expect(remounted.get().value).toBe("Newer text from another view");
		expect(state.get().value.pending).toBeUndefined();
		expect(store.cell(inputStateKey("other_session", "input-answer", "request_exact"), () => "").get().value).toBe("");
		expect(store.cell(inputStateKey(context.sessionId, "input-answer", "other_request"), () => "").get().value).toBe("");
	});

	it("uses dedicated answer byte/depth admission rather than generic command limits", async () => {
		const observed: unknown[] = [];
		vi.stubGlobal("fetch", vi.fn(async (ignoredUrl: RequestInfo | URL, init?: RequestInit) => {
			observed.push(JSON.parse(String(init?.body)).payload.answer);
			return new Response(JSON.stringify(accepted));
		}));
		let nested: JsonValue = null;
		for (let index = 0; index < INPUT_REQUEST_ANSWER_MAX_DEPTH; index++) nested = [nested];
		const maxText = "x".repeat(INPUT_REQUEST_ANSWER_MAX_BYTES - 2);
		for (const answer of [nested, maxText]) {
			await submitPreparedConversationCommand(prepareInputRequestAnswer(context, { inputRequestId: "request_exact", answer }));
		}
		expect(observed).toEqual([nested, maxText]);
		for (const answer of [[nested], `${maxText}x`]) {
			expect(() => prepareInputRequestAnswer(context, { inputRequestId: "request_exact", answer })).toThrow();
		}
		expect(observed).toHaveLength(2);
	});

	it("rejects accessors before observing answer data", () => {
		const getter = vi.fn(() => "hidden");
		const input = { inputRequestId: "request_exact" };
		Object.defineProperty(input, "answer", { enumerable: true, get: getter });
		expect(() => prepareInputRequestAnswer(context, input as never)).toThrow();
		expect(getter).not.toHaveBeenCalled();
	});

	it("clears the submitted draft only after a successful receipt", async () => {
		vi.useFakeTimers();
		let resolve: (response: Response) => void = () => { throw new Error("Missing deferred receipt"); };
		const reply = new Promise<Response>((done) => { resolve = done; });
		const order: string[] = [];
		const store = new ConversationInputStore();
		const scope = inputStateKey(context.sessionId, "input-answer", "request_exact");
		const draft = store.cell(scope, () => "  exact answer  ");
		const snapshot = draft.get();
		const state = store.cell<InputActionState>(`action:${scope}`, () => ({ busy: false }));
		vi.stubGlobal("fetch", vi.fn((ignoredUrl: RequestInfo | URL, init?: RequestInit) => {
			expect(JSON.parse(String(init?.body)).payload.answer).toBe("  exact answer  ");
			order.push("submitted");
			return reply;
		}));
		const admission = parseInputRequestAnswerDraft("text", snapshot.value);
		expect(admission.ok).toBe(true);
		if (!admission.ok) throw new Error(admission.message);
		const command = prepareInputRequestAnswer(context, { inputRequestId: "request_exact", answer: admission.answer });
		order.push("optimistic");
		const result = executeInputAction(state, { command, onAccepted: () => {
			draft.clearIfRevision(snapshot.revision, "");
			order.push("cleared");
		} }, submitPreparedConversationCommand);
		expect(order).toEqual(["optimistic", "submitted"]);
		expect(draft.get().value).toBe("  exact answer  ");
		expect(state.get().value.busy).toBe(true);
		resolve(new Response(JSON.stringify(accepted)));
		await result;
		expect(state.get().value).toMatchObject({ busy: false, feedback: { error: false, retry: false } });
		expect(draft.get().value).toBe("");
		expect(order).toEqual(["optimistic", "submitted", "cleared"]);
	});

	it.each(["rejected promise", "failed receipt"])("retains the draft and removes optimism after %s", async (mode) => {
		const store = new ConversationInputStore();
		const scope = inputStateKey(context.sessionId, "input-answer", "request_exact");
		const draft = store.cell(scope, () => "Keep answer");
		const snapshot = draft.get();
		const state = store.cell<InputActionState>(`action:${scope}`, () => ({ busy: false }));
		const onAdmitted = vi.fn(() => { draft.clearIfRevision(snapshot.revision, ""); });
		const optimisticMessages = new Set<string>();
		const onOptimisticFailure = vi.fn((messageId: string) => { optimisticMessages.delete(messageId); });
		const failed = commandResultDTOSchema.parse({ status: "failed", command_id: "command_answer", command_type: "input_request.answer", error: { code: "invalid_answer", message: "Invalid answer" } });
		vi.stubGlobal("fetch", vi.fn(async () => {
			if (mode === "rejected promise") throw new TypeError("Unknown receipt");
			return new Response(JSON.stringify(failed));
		}));
		const admission = parseInputRequestAnswerDraft("text", snapshot.value);
		expect(admission.ok).toBe(true);
		if (!admission.ok) throw new Error(admission.message);
		const command = prepareInputRequestAnswer(context, { inputRequestId: "request_exact", answer: admission.answer });
		optimisticMessages.add("optimistic_answer");
		await executeInputAction(state, { command, onAccepted: onAdmitted,
			onFailed: () => { onOptimisticFailure("optimistic_answer"); },
		}, submitPreparedConversationCommand);
		expect(state.get().value).toMatchObject({ busy: false, feedback: { error: true, retry: mode === "rejected promise" } });
		expect(draft.get().value).toBe("Keep answer");
		expect(optimisticMessages.size).toBe(0);
		expect(onAdmitted).not.toHaveBeenCalled();
		expect(onOptimisticFailure).toHaveBeenCalledExactlyOnceWith("optimistic_answer");
	});
});
