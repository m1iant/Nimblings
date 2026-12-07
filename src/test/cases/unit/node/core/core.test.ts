import { describe, expect, it } from "vitest";
import {
	assertJsonSafe,
	sortedJson,
	commandResultDTOSchema,
	createCancellationController,
	effectiveAbilityPolicySchema,
	isJsonSafe,
	readModelHintSchema,
	runtimeRefSchema,
	serverPushSchema,
	uniqueReadModelHints,
	uniqueRuntimeRefs,
	validateJsonSchemaLite,
} from "../../../../../core/index";
import type { JsonValue } from "../../../../../core/index";

describe("core public schemas", () => {
	it("accepts an explicit empty allow-list as a durable deny-all policy", () => {
		const policy = effectiveAbilityPolicySchema.parse({
			id: "policy_deny_all",
			profile: "custom",
			sourcePolicyIds: ["policy_parent"],
			computedAt: "2026-07-02T00:00:00.000Z",
			nodeKindCapsApplied: [],
			tools: {
				toolIds: { allow: [] },
				toolTags: { allow: [] },
				mutating: "deny",
			},
			files: {
				read: { allow: [] },
				write: { allow: [] },
				delete: { allow: [] },
			},
			shell: {
				enabled: false,
				cwd: { allow: [] },
				commands: { allow: [] },
				pty: "deny",
			},
			web: { search: "deny", fetch: "deny", domains: { allow: [] } },
			mcp: {
				servers: { allow: [] },
				tools: { allow: [] },
				resources: { allow: [] },
			},
			skills: { skillNames: { allow: [] }, load: "deny" },
			agents: {
				spawn: "deny",
				agentKinds: { allow: [] },
				maxDepth: 0,
				maxFanout: 0,
				maxParallelChildren: 0,
			},
			typescript: {
				execute: "deny",
				bindings: { allow: [] },
				maxTimeoutMs: 1,
			},
			variables: { read: { allow: [] }, write: { allow: [] } },
		});

		expect(policy.tools.toolIds?.allow).toEqual([]);
		expect(policy.agents.agentKinds?.allow).toEqual([]);
	});

	it("validates event and command envelopes", () => {
		expect(
			commandResultDTOSchema.parse({
				status: "accepted",
				command_id: "cmd_1",
				command_type: "flow.run_graph_version",
			}).status,
		).toBe("accepted");
	});

	it("validates shared Conversation refs, hints, and de-dupe helpers", () => {
		expect(
			runtimeRefSchema.parse({
				kind: "actor",
				session_id: "session_test",
				actor_id: "actor_captain",
			}).kind,
		).toBe("actor");
		expect(
			runtimeRefSchema.parse({
				kind: "conversation_turn",
				session_id: "session_test",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
			}).kind,
		).toBe("conversation_turn");
		expect(
			readModelHintSchema.parse({
				kind: "conversation_page",
				session_id: "session_test",
				conversation_id: "conversation_1",
			}).kind,
		).toBe("conversation_page");
		expect(
			readModelHintSchema.parse({
				kind: "message",
				session_id: "session_test",
				message_id: "message_1",
				conversation_id: "conversation_1",
			}).kind,
		).toBe("message");
		expect(
			runtimeRefSchema.parse({
				kind: "teammate",
				session_id: "session_test",
				teammate_id: "developer",
			}).kind,
		).toBe("teammate");
		expect(
			runtimeRefSchema.parse({
				kind: "content",
				session_id: "session_test",
				content_id: "content_1234",
				role: "model.response.normalized",
			}),
		).toMatchObject({ kind: "content", role: "model.response.normalized" });
		expect(
			readModelHintSchema.parse({
				kind: "teammate_detail",
				session_id: "session_test",
				teammate_id: "developer",
			}).kind,
		).toBe("teammate_detail");
		expect(
			readModelHintSchema.parse({
				kind: "teammate_list",
				session_id: "session_test",
			}).kind,
		).toBe("teammate_list");
		expect(
			runtimeRefSchema.safeParse({
				kind: "conversation_turn_wait",
				session_id: "session_test",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
				turn_wait_id: "turn_wait_1",
			}).success,
		).toBe(false);
		expect(
			uniqueRuntimeRefs([
				{
					kind: "conversation",
					session_id: "session_test",
					conversation_id: "conversation_1",
				},
				{
					kind: "conversation",
					session_id: "session_test",
					conversation_id: "conversation_1",
				},
				undefined,
			]),
		).toHaveLength(1);
		expect(
			uniqueReadModelHints([
				{
					kind: "conversation_page",
					session_id: "session_test",
					conversation_id: "conversation_1",
				},
				{
					kind: "conversation_page",
					session_id: "session_test",
					conversation_id: "conversation_1",
				},
				undefined,
			]),
		).toHaveLength(1);
	});

	it("covers graph variants, JSON utilities, command envelopes, and cancellation", () => {
		expect(isJsonSafe({ a: [1, true, null] })).toBe(true);
		expect(isJsonSafe(Number.NaN)).toBe(false);
		expect(() => assertJsonSafe(Number.POSITIVE_INFINITY)).toThrow(
			"value must be JSON-safe",
		);
		expect(sortedJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
		expect(
			validateJsonSchemaLite(
				{ count: 1, extra: true },
				{
					type: "object",
					required: ["name"],
					properties: { count: { type: "integer" } },
					additionalProperties: false,
				},
			),
		).toBe("$.name is required; received keys: count, extra");
		// A key the schema knows is not offered as a misspelling of the missing one; an unknown one is.
		const graphLike: JsonValue = {
			type: "object",
			required: ["nodes", "edges"],
			properties: { nodes: { type: "array" }, edges: { type: "array" } },
		};
		expect(validateJsonSchemaLite({ nodes: [] }, graphLike)).toBe("$.edges is required; received keys: nodes");
		expect(validateJsonSchemaLite({ nodes: [], edgez: [] }, graphLike)).toBe("$.edges is required; received keys: nodes, edgez (did you mean edgez?)");
		expect(validateJsonSchemaLite("red", { enum: ["blue"] })).toBe(
			'$ did not match any enum value; allowed: "blue"',
		);
		expect(validateJsonSchemaLite("red", { const: "blue" })).toBe(
			'$ must be the constant "blue"',
		);
		expect(
			validateJsonSchemaLite([1, "bad"], { items: { type: "number" } }),
		).toBe("$[1] expected number, received string");
		expect(
			validateJsonSchemaLite("ok", {
				anyOf: [{ type: "number" }, { type: "string" }],
			}),
		).toBeNull();
		expect(
			validateJsonSchemaLite(
				{ target: { kind: "agent" } },
				{
					type: "object",
					properties: {
						target: {
							anyOf: [
								{
									type: "object",
									required: ["kind", "actor_id"],
									properties: { kind: { const: "agent" } },
								},
								{
									type: "object",
									required: ["kind", "teammate_id"],
									properties: { kind: { const: "teammate" } },
								},
							],
						},
					},
				},
			),
		).toBe(
			"$.target did not match anyOf: [0] $.target.actor_id is required; received keys: kind; [1] $.target.teammate_id is required; received keys: kind",
		);
		expect(
			validateJsonSchemaLite("ok", {
				anyOf: [{ type: "string" }],
				enum: ["expected"],
			}),
		).toBe('$ did not match any enum value; allowed: "expected"');
		const cancellation = createCancellationController<string>("cancelled");
		const reasons: string[] = [];
		cancellation.onAbort((reason) => reasons.push(reason));
		expect(cancellation.abort()).toBe(true);
		expect(cancellation.abort("late")).toBe(false);
		cancellation.onAbort((reason) => reasons.push(`after:${reason}`));
		expect(reasons).toEqual(["cancelled", "after:cancelled"]);
	});

	it("validates ServerPush v1 envelopes and rejects obsolete shapes", () => {
		const base = {
			session_id: "session_test",
			server_message_id: "server_message_1",
			sent_at: "2026-05-16T00:00:00.000Z",
		};
		expect(
			serverPushSchema.parse({
				...base,
				kind: "target_updated",
				latest_event_seq: 7,
				affected_targets: [
					{
						kind: "flow_run",
						session_id: "session_test",
						flow_run_id: "flow_run_1",
					},
				],
				affected_refs: [
					{
						kind: "operation",
						session_id: "session_test",
						operation_id: "operation_1",
					},
				],
				read_model_hints: [
					{
						kind: "flow_run_page",
						session_id: "session_test",
						flow_run_id: "flow_run_1",
					},
				],
			}).kind,
		).toBe("target_updated");
		expect(
			serverPushSchema.parse({
				...base,
				kind: "content_delta",
				stream_id: "stream_shell_stdout_1",
				content_kind: "shell_stdout",
				sequence: 1,
				text_delta: "ready\n",
			}).kind,
		).toBe("content_delta");
		expect(
			serverPushSchema.parse({
				...base,
				kind: "model_activity",
				model_call_id: "model_call_1",
				tool_call_id: "tool_call_1",
				tool_id: "tool:graph.update",
				status: "preparing",
			}).kind,
		).toBe("model_activity");
		expect(
			serverPushSchema.parse({
				...base,
				kind: "heartbeat",
				latest_event_seq: 7,
			}).kind,
		).toBe("heartbeat");
		expect(
			serverPushSchema.parse({
				...base,
				kind: "server_notice",
				code: "reload_required",
				message: "Reload read models.",
			}).kind,
		).toBe("server_notice");
		expect(
			serverPushSchema.safeParse({
				kind: "target_updated",
				server_message_id: "old",
				latest_event_seq: 7,
				hints: [],
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...base,
				kind: "server_notice",
				notice: "old shape",
			}).success,
		).toBe(false);
	});

	it("rejects malformed ServerPush v1 envelopes", () => {
		const base = {
			session_id: "session_test",
			server_message_id: "server_message_1",
			sent_at: "2026-05-16T00:00:00.000Z",
		};
		const variants = [
			{
				...base,
				kind: "target_updated",
				latest_event_seq: 7,
				affected_targets: [],
				read_model_hints: [],
			},
			{
				...base,
				kind: "content_delta",
				stream_id: "stream_shell_stdout_1",
				content_kind: "shell_stdout",
				text_delta: "ready\n",
			},
			{
				...base,
				kind: "model_activity",
				model_call_id: "model_call_1",
				tool_call_id: "tool_call_1",
				tool_id: "tool:shell",
				status: "preparing",
			},
			{ ...base, kind: "heartbeat", latest_event_seq: 7 },
			{ ...base, kind: "server_notice", code: "reload_required" },
		];

		for (const variant of variants) {
			for (const required of ["session_id", "server_message_id", "sent_at"]) {
				const malformed = { ...variant };
				delete (malformed as Record<string, unknown>)[required];
				expect(serverPushSchema.safeParse(malformed).success).toBe(false);
			}
		}

		expect(
			serverPushSchema.safeParse({
				...variants[0],
				payload: { command: "java SimpleHttpServer" },
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...variants[0],
				payload_json: { command: "java SimpleHttpServer" },
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...variants[0],
				event_id: "evt_1",
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...variants[0],
				event_seq: 7,
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...base,
				kind: "content_delta",
				stream_id: "stream_shell_stdout_1",
				content_kind: "shell_log",
				text_delta: "ready\n",
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...base,
				kind: "heartbeat",
				latest_event_seq: -1,
			}).success,
		).toBe(false);
		expect(
			serverPushSchema.safeParse({
				...base,
				kind: "server_notice",
				code: "unknown_notice",
			}).success,
		).toBe(false);
	});
});
