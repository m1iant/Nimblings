import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";
import { describe, expect, it } from "vitest";
import type { Page } from "@playwright/test";
import { ReplayWatchConversation } from "../../../tooling/replay/commands/replayWatchConversation";
import type { WebUIAction } from "../../../tooling/replay/webuiActionSchema";
import { baseScenario, captainMessage, captainResponse } from "../../../support/replay/engine/scenarioInputHarness.support";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { createTriggerSourceCommandObserver, triggerSourceInputDigest, validateTriggerSourcePolicy, withTriggerSourceCompatibility } from "../../../tooling/replay/engine/triggerSourceCompat";

function captainQueueSource(second = false) {
	const base = baseScenario({ input_state: "authoring" });
	const input = parseScenarioInputDocuments(JSON.stringify({ ...base, actions: (base.actions as { kind: string }[]).map(action => action.kind === "captain.prompt.submit" ? {
		...action, kind: "conversation.message.submit", target: { ref: { type: "conversation", scope: "for_channel", channel_id: "captain" } }, payload: { mode: "queue" },
	} : action) }), [captainMessage(), captainResponse({ content: "Ready.", tool_calls: [] })].map(row => JSON.stringify(row)).join("\n"));
	const source = second ? parseScenarioInputDocuments(JSON.stringify({ ...input.scenario, actions: [...input.scenario.actions, { ...input.scenario.actions[1], action_id: "captain-second", message_entry_id: "captain-second-message" }] }), [...input.conversation, captainMessage({ entry_id: "captain-second-message", turn_ordinal: 2 })].map(row => JSON.stringify(row)).join("\n")) : input;
	return { input: source, policy: { schema_version: 1, input_sha256: triggerSourceInputDigest(source), captain_user_turns: [{ source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user" }, ...(second ? [{ source_action_id: "captain-second", message_entry_id: "captain-second-message", conversation_channel: "captain", turn_kind: "user" }] : [])], inserted_turns: [] } };
}

describe("Captain queue trigger admission", () => {
	it("admits the exact Captain queue source and rejects missing/duplicate sources", () => {
		const { input, policy } = captainQueueSource();
		expect(() => validateTriggerSourcePolicy(input, policy)).not.toThrow();
		for (const rules of [[], [...policy.captain_user_turns, ...policy.captain_user_turns]]) expect(() => validateTriggerSourcePolicy(input, { ...policy, captain_user_turns: rules })).toThrow();
	});
	it.each(["guide", "other recipient"])("rejects a %s action declared as the Captain user source", change => {
		const source = captainQueueSource();
		const policy = source.policy;
		const input = { ...source.input, scenario: { ...source.input.scenario, actions: source.input.scenario.actions.map((action, i) => i !== 1 ? action : {
			...action, ...(change === "guide" ? { payload: { ...action.payload, mode: "guide" } } : { target: { ref: { type: "conversation", scope: "for_channel", channel_id: "other" } } }),
		}) } };
		expect(() => validateTriggerSourcePolicy(input, { ...policy, input_sha256: triggerSourceInputDigest(input) })).toThrow();
	});
	it("rejects empty, switched, undeclared or reused actual dispatch identities", async () => {
		const { input, policy } = captainQueueSource(true);
		await withTriggerSourceCompatibility(input, policy, () => {
			const observe = createTriggerSourceCommandObserver(input);
			expect(() => observe("captain-turn-01", " ")).toThrow();
			expect(() => observe("not-declared", "browser")).toThrow();
			observe("captain-turn-01", "browser");
			observe("captain-turn-01", "browser"); // Native idempotent admission is preserved.
			expect(() => observe("captain-second", "browser")).toThrow(/already assigned/);
			expect(() => observe("captain-turn-01", "another-browser")).toThrow();
		});
	});
});

function teammateMessageSource() {
	const text = "Inventory the existing materials.";
	const action: WebUIAction = { action_id: "teammate-message", kind: "conversation.message.submit",
		target: { ref: { type: "conversation", scope: "for_channel", channel_id: "curator" } },
		payload: { mode: "queue", text }, wait_for: { kind: "none" }, timeout_ms: 1000 };
	const input = parseScenarioInputDocuments(JSON.stringify(baseScenario({
		input_state: "authoring",
		actors: [{ actor_key: "captain", expected_kind: "captain" }, { actor_key: "curator", expected_kind: "teammate", teammate_id: "curator" }],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, { channel_id: "curator", kind: "teammate_direct", actor_key: "curator",
			expected_actor_kind: "teammate", expected_teammate_id: "curator", created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "create-curator" } }],
		actions: [...(baseScenario().actions as unknown[]), { ...action, message_entry_id: "curator-message", payload: { mode: "queue" } }],
	})), [captainMessage(), captainResponse({ tool_calls: [{ tool_call_id: "create-curator", tool_id: "tool:teammate.create",
		arguments_json: { id: "curator", name: "Curator", description: "Inventory materials", prompt: text } }] }),
		{ entry_id: "curator-message", channel_id: "curator", turn_ordinal: 1, kind: "message", role: "user", content: text }].map(row => JSON.stringify(row)).join("\n"));
	return { input, action, policy: { schema_version: 1, input_sha256: triggerSourceInputDigest(input),
		captain_user_turns: [{ source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user" }],
		conversation_turns: [{ source_action_id: action.action_id, conversation_channel: "curator", turn_ordinal: 1 }], inserted_turns: [] } };
}

/** The real Send transport order, including the message request blocked behind bootstrap admission. */
function teammateSendPage(bootstrap: boolean, messages: Array<{ client_command_id: string; payload: Record<string, unknown> }>, beforeSend: (path: string, body: unknown) => void, messagePath = "/sessions/session/conversations/direct/agent-messages") {
	type Request = { method(): string; url(): string; postDataJSON(): unknown };
	type Response = { request(): Request; ok(): boolean; status(): number; json(): Promise<unknown> };
	type Route = { request(): Request; continue(): Promise<void>; fallback(): Promise<void>; abort(): Promise<void> };
	const requests: Array<{ matches(value: Request): boolean; resolve(value: Request): void }> = [];
	const responses: Array<{ matches(value: Response): boolean; resolve(value: Response): void }> = [];
	let routes: Array<{ pattern: string; handler(route: Route): Promise<void> }> = [];
	const jobs: Promise<void>[] = [];
	const post = async (path: string, body: unknown) => {
		const request: Request = { method: () => "POST", url: () => `http://localhost${path}`, postDataJSON: () => body };
		for (const waiter of requests.splice(0)) { if (waiter.matches(request)) waiter.resolve(request); else requests.push(waiter); }
		const matching = routes.filter(route => route.pattern === "**/*" || path.endsWith("/agent-messages")).reverse();
		const dispatch = async (index: number): Promise<void> => {
			if (index < matching.length) return matching[index]!.handler({ request: () => request, fallback: () => dispatch(index + 1), abort: async () => {}, continue: () => dispatch(matching.length) });
			beforeSend(path, body);
			const response: Response = { request: () => request, ok: () => true, status: () => 200,
				json: async () => path.endsWith("/conversation") ? { status: "created", conversation_id: "direct", actor_id: "actor_curator" } : { status: "accepted" } };
			for (const waiter of responses.splice(0)) { if (waiter.matches(response)) waiter.resolve(response); else responses.push(waiter); }
		};
		await dispatch(0);
	};
	const page = {
		waitForRequest: (matches: (request: Request) => boolean) => new Promise<Request>(resolve => requests.push({ matches, resolve })),
		waitForResponse: (matches: (response: Response) => boolean) => new Promise<Response>(resolve => responses.push({ matches, resolve })),
		route: async (pattern: string, handler: (route: Route) => Promise<void>) => { routes.push({ pattern, handler }); },
		unroute: async (pattern: string, handler: (route: Route) => Promise<void>) => { routes = routes.filter(route => route.pattern !== pattern || route.handler !== handler); },
		locator: () => ({ locator: () => ({ click: async () => {
			const opening = bootstrap; bootstrap = false;
			const job = (opening ? post("/sessions/session/teammates/curator/conversation", { client_command_id: "browser-bootstrap", payload: {} }) : Promise.resolve())
				.then(() => post(messagePath, messages.shift()!));
			jobs.push(job); void job.catch(() => {});
		} }) }),
	} as unknown as Page;
	return { page, settle: () => Promise.all(jobs), routeCount: () => routes.length };
}

describe("Captain queue shared page gate", () => {
	it.each(["valid", "wrong actor", "wrong conversation", "legacy", "missing binder"])("binds before native admission and fails closed: %s", async fault => {
		const { input, policy } = captainQueueSource();
		await withTriggerSourceCompatibility(input, policy, async scope => {
			const action = input.actions[1]!, path = "/sessions/session/captain-turns";
			const payload = { conversation_id: "conversation_captain", input_content: { parts: [{ type: "text", text: action.payload.text }] }, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } };
			const body = { client_command_id: "browser-captain-queue", payload: structuredClone(payload) as Record<string, unknown> };
			if (fault === "wrong actor") body.payload.requested_by = { ...payload.requested_by, actor_id: "other" };
			if (fault === "wrong conversation") body.payload.conversation_id = "other";
			if (fault === "legacy") { delete body.payload.input_content; body.payload.message_text = action.payload.text; }
			let sent = 0;
			const browser = teammateSendPage(false, [body], () => { expect(scope.userCommands.get(action.action_id)).toBe(body.client_command_id); sent++; }, path);
			const controller = new ReplayWatchConversation(browser.page);
			const observe = createTriggerSourceCommandObserver(input);
			const execute = controller.execute({ action, request: { method: "POST", path, body: { client_command_id: "normalized_captain-turn-01", payload } },
				...(fault === "missing binder" ? {} : { observe_dispatch: (actual: { body?: unknown }) => observe(action.action_id, (actual.body as typeof body).client_command_id) }) });
			if (fault === "valid") { await expect(execute).resolves.toEqual({ status: "accepted" }); expect(sent).toBe(1); }
			else { await expect(execute).rejects.toThrow(); expect(sent).toBe(0); expect(scope.userCommands.size).toBe(0); }
			if (fault === "valid" || fault === "missing binder") await controller.close();
			else await expect(controller.close()).rejects.toThrow();
			await browser.settle(); expect(browser.routeCount()).toBe(0);
		});
	});
});

describe("Teammate Send trigger identity", () => {
	it("binds only agent-messages when the first Send also creates a Conversation", async () => {
		const { input, action, policy } = teammateMessageSource();
		await withTriggerSourceCompatibility(input, policy, async scope => {
			const observe = createTriggerSourceCommandObserver(input), bound: string[] = [], sent: string[] = [], boundAtMessageSend: string[][] = [];
			const body = { client_command_id: "browser-message", payload: { message: action.payload.text as string } };
			const browser = teammateSendPage(true, [body], (path, actual) => {
				sent.push(path);
				if (path.endsWith("/agent-messages")) boundAtMessageSend.push([...bound]);
			});
			const controller = new ReplayWatchConversation(browser.page);
			const registrations: string[] = [];
			const observeDispatch = (request: { path: string; body?: unknown }) => { const id = (request.body as typeof body).client_command_id; registrations.push(id); if (request.path.endsWith("/agent-messages")) { observe(action.action_id, id); bound.push(id); } };
			try {
				await expect(controller.execute({ action, request: { method: "POST", path: "/sessions/session/teammates/curator/conversation", body: { client_command_id: "browser-bootstrap", payload: {} }, page_action_plan: { kind: "teammate-first", session_id: "session", client_command_id: "normalized-message", text: action.payload.text as string } }, observe_dispatch: observeDispatch })).resolves.toEqual({ status: "created", conversation_id: "direct", actor_id: "actor_curator" });
				await expect(controller.execute({ action, request: { method: "POST", path: "/sessions/session/conversations/direct/agent-messages", body }, observe_dispatch: observeDispatch })).resolves.toEqual({ status: "accepted" });
				expect(registrations).toEqual(["browser-bootstrap", "browser-message"]);
				expect(bound).toEqual(["browser-message"]);
				expect(boundAtMessageSend).toEqual([["browser-message"]]);
				expect(scope.userCommands.get(action.action_id)).toBe("browser-message");
				expect(sent).toEqual(["/sessions/session/teammates/curator/conversation", "/sessions/session/conversations/direct/agent-messages"]);
			} finally { await controller.close(); await browser.settle(); }
			expect(browser.routeCount()).toBe(0);
		});
	});
	it("still rejects two different message command identities for one action", async () => {
		const { input, action, policy } = teammateMessageSource();
		await withTriggerSourceCompatibility(input, policy, async () => {
			const observe = createTriggerSourceCommandObserver(input);
			const bodies = ["browser-message-one", "browser-message-two"].map(clientCommandId => ({ client_command_id: clientCommandId, payload: { message: action.payload.text as string } }));
			const browser = teammateSendPage(false, [...bodies], () => {});
			const controller = new ReplayWatchConversation(browser.page);
			const execute = (body: typeof bodies[number]) => controller.execute({ action, request: { method: "POST", path: "/sessions/session/conversations/direct/agent-messages", body },
				observe_dispatch: request => observe(action.action_id, (request.body as typeof body).client_command_id) });
			try {
				await expect(execute(bodies[0]!)).resolves.toEqual({ status: "accepted" });
				await expect(execute(bodies[1]!)).rejects.toThrow("cannot change its observed command identity");
			} finally { await expect(controller.close()).rejects.toThrow("cannot change its observed command identity"); await browser.settle(); }
			expect(browser.routeCount()).toBe(0);
		});
	});
});

describe("visible queued Guide authority", () => {
	it("binds an existing Teammate's actual browser command before it reaches the product", async () => {
		const path = "/sessions/session/conversations/direct/agent-messages";
		const body = { client_command_id: "browser-command", payload: { message: "Inventory the existing materials." } };
		const request = { method: () => "POST", url: () => `http://localhost${path}`, postDataJSON: () => body };
		let responded!: (response: unknown) => void;
		let handler: ((route: unknown) => Promise<void>) | undefined;
		const order: string[] = [];
		const transport = async () => {
			expect(order).toEqual(["bound"]);
			order.push("sent");
			responded({ ok: () => true, json: async () => ({ status: "accepted" }) });
		};
		const click = async () => {
			if (handler) await handler({ request: () => request, continue: transport });
			else await transport();
		};
		const page = {
			waitForResponse: () => new Promise(resolve => { responded = resolve; }),
			route: async (_: unknown, next: typeof handler) => { handler = next; },
			unroute: async () => { handler = undefined; },
			locator: () => ({ locator: () => ({ click }) }),
		} as unknown as Page;
		const action: WebUIAction = { action_id: "teammate-message", kind: "conversation.message.submit",
			target: { ref: { type: "conversation", scope: "for_channel", channel_id: "curator" } },
			payload: { mode: "queue", text: body.payload.message }, wait_for: { kind: "none" }, timeout_ms: 1000 };
		const controller = new ReplayWatchConversation(page);
		await expect(controller.execute({ action, request: { method: "POST", path, body }, observe_dispatch: actual => {
			expect(actual).toEqual({ method: "POST", path, body });
			order.push("bound");
		} })).resolves.toEqual({ status: "accepted" });
		expect(order).toEqual(["bound", "sent"]);
		expect(handler).toBeUndefined();
	});
	it.each(["target_command_id", "queue_scope", "expected_turn_id", "expected_input_item_id", "expected_snapshot_event_seq", "requested_by"])("fully compares Guide %s through the shared gate", field => {
		const payload = { target_command_id: "queued", queue_scope: "conversation:direct", expected_turn_id: "turn", expected_input_item_id: "item", expected_snapshot_event_seq: 17, requested_by: { actor_id: "actor", conversation_id: "direct" } };
		const expected = { method: "POST" as const, path: "/sessions/session/queue/guide", body: { client_command_id: "normalized", payload } };
		expect(() => assertReplayPageActionRequest(expected, { ...expected, body: { client_command_id: "browser", payload } })).not.toThrow();
		const changed = { ...payload, [field]: field === "requested_by" ? { actor_id: "other", conversation_id: "direct" } : "other" };
		expect(() => assertReplayPageActionRequest(expected, { ...expected, body: { client_command_id: "browser", payload: changed } })).toThrow();
	});
});
