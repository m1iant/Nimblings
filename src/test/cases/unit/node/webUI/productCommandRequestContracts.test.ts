import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { INPUT_REQUEST_ANSWER_MAX_DEPTH } from "../../../../../core";
import {
	admitProductCommandRequest,
	buildProductCommandPayload,
	buildProductCommandRequestEnvelope,
	PRODUCT_COMMAND_RESOURCE_LIMITS,
	type ProductCommandRequestInput,
	type ProductCommandRouteIdentity,
} from "../../../../../webUI/data/productCommandRequestContracts";

const requestedBy = {
	actor_id: "actor_captain",
	conversation_id: "conversation_42",
	turn_id: "turn_42",
};

describe("product command request contract", () => {
	it("admits an exact AINode prompt edit and rejects an empty task", () => {
		const input = {
			kind: "graph.ai_node.update" as const,
			graph_id: "graph_42",
			base_snapshot_id: "snapshot_42",
			graph_node_id: "node_42",
			initial_prompt: "Updated task",
			requested_by: requestedBy,
		};
		const route = { kind: "graph.ai_node.update" as const, session_id: "session_42" };
		expect(admitProductCommandRequest(input, "client_edit", route)).toMatchObject({
			method: "POST",
			path: "/sessions/session_42/graph-previews/ai-node",
			body: { client_command_id: "client_edit" },
		});
		expect(admitProductCommandRequest({ ...input, initial_prompt: "  " }, "client_empty", route)).toBeUndefined();
	});

	it("keeps identity/path at 4096 while admitting bounded user content through 64 KiB", () => {
		const request = (length: number) =>
			admitProductCommandRequest(
				{
					kind: "captain.prompt.submit",
					message_text: "x".repeat(length),
					requested_by: requestedBy,
				},
				"client_long_user_content",
				{ kind: "captain.prompt.submit", session_id: "session_42" },
			);
		expect(
			request(PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength),
		).toBeDefined();
		expect(
			request(PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength + 1),
		).toBeUndefined();
		expect(
			admitProductCommandRequest(
				{
					kind: "captain.prompt.submit",
					message_text: "Build it",
					requested_by: requestedBy,
				},
				"c".repeat(PRODUCT_COMMAND_RESOURCE_LIMITS.maxIdLength + 1),
				{ kind: "captain.prompt.submit", session_id: "session_42" },
			),
		).toBeUndefined();
	});

	it("builds exact payloads for every scenario-runner mutation family", () => {
		const cases: ReadonlyArray<
			readonly [ProductCommandRequestInput, Readonly<Record<string, unknown>>]
		> = [
			[
				{ kind: "session.create", title: "Nimblings", requested_by: requestedBy },
				{ title: "Nimblings", requested_by: requestedBy },
			],
			[
				{
					kind: "captain.prompt.submit",
					message_text: "Build it",
					conversation_id: "conversation_42",
					requested_by: requestedBy,
				},
				{
					message_text: "Build it",
					conversation_id: "conversation_42",
					requested_by: requestedBy,
				},
			],
			[
				{
					kind: "graph.preview.confirm",
					graph_id: "graph_42",
					preview_id: "preview_42",
					preview_hash: "hash_42",
					requested_by: requestedBy,
				},
				{
					graph_id: "graph_42",
					preview_id: "preview_42",
					confirmed: true,
					preview_hash: "hash_42",
					source: "webui_graph_preview_confirm",
					requested_by: requestedBy,
				},
			],
			[
				{
					kind: "graph.ai_node.update",
					graph_id: "graph_42",
					base_snapshot_id: "snapshot_42",
					graph_node_id: "node_42",
					initial_prompt: "Updated task",
					requested_by: requestedBy,
				},
				{
					graph_id: "graph_42",
					base_snapshot_id: "snapshot_42",
					graph_node_id: "node_42",
					initial_prompt: "Updated task",
					requested_by: requestedBy,
				},
			],
			[{ kind: "flow.pause", requested_by: requestedBy }, { requested_by: requestedBy }],
			[
				{
					kind: "input.answer",
					answer: { environment: "staging", replicas: 2 },
					requested_by: requestedBy,
				},
				{
					answer: { environment: "staging", replicas: 2 },
					requested_by: requestedBy,
				},
			],
			[
				{
					kind: "conversation.message.submit",
					message_text: "Guidance",
					requested_by: requestedBy,
				},
				{
					message_text: "Guidance",
					requested_by: requestedBy,
				},
			],
			[
				{
					kind: "conversation.continue",
					handoff_text: "Continue",
					requested_by: requestedBy,
				},
				{ handoff_text: "Continue", requested_by: requestedBy },
			],
		];

		for (const [input, expected] of cases) {
			expect(buildProductCommandPayload(input), input.kind).toEqual(expected);
		}
	});

	it("uses the same pure payload in the exact client command envelope", () => {
		const input = {
			kind: "graph.run.start",
			graph_id: "graph_42",
			requested_by: requestedBy,
		} as const;
		expect(buildProductCommandRequestEnvelope(input, "client_42")).toEqual({
			client_command_id: "client_42",
			payload: { graph_id: "graph_42", requested_by: requestedBy },
		});
	});

	it("owns ordinary AINode guidance and keeps Continue a distinct command", () => {
		const admitted = (input: ProductCommandRequestInput): boolean =>
			buildProductCommandRequestEnvelope(input, "client_guidance") !==
			undefined;
		expect(
			admitted({
				kind: "conversation.message.submit",
				message_text: "Guidance",
				requested_by: requestedBy,
			}),
		).toBe(true);
		expect(
			admitted({
				kind: "conversation.continue",
				handoff_text: "Continue",
				requested_by: requestedBy,
			}),
		).toBe(true);
	});

	it("rejects deleted guidance modes and emits the exact ordinary envelope", () => {
		const invalid = [
			{
				kind: "conversation.message.submit",
				message_text: "Guidance",
				mode: "queue_after_turn",
				requested_by: requestedBy,
			},
			{
				kind: "conversation.message.submit",
				message_text: "Guidance",
				expected_active_turn_id: "turn_active",
				requested_by: requestedBy,
			},
		] as const;
		expect(
			invalid
				.map((input, index) =>
					buildProductCommandRequestEnvelope(
						input as ProductCommandRequestInput,
						`client_invalid_${index}`,
					),
				)
				.every((envelope) => envelope === undefined),
		).toBe(true);

		expect([
			buildProductCommandRequestEnvelope(
				{
					kind: "conversation.message.submit",
					message_text: "Guidance",
					requested_by: requestedBy,
				},
				"client_guidance",
			),
			buildProductCommandRequestEnvelope(
				{
					kind: "conversation.continue",
					handoff_text: "Continue",
					requested_by: requestedBy,
				},
				"client_continue",
			),
		]).toEqual([
			{
				client_command_id: "client_guidance",
				payload: {
					message_text: "Guidance",
					requested_by: requestedBy,
				},
			},
			{
				client_command_id: "client_continue",
				payload: { handoff_text: "Continue", requested_by: requestedBy },
			},
		]);
	});

	it("rejects malformed client ids requesters texts modes and payload ids", () => {
		const validCaptain = {
			kind: "captain.prompt.submit",
			message_text: "Build it",
			conversation_id: "conversation_42",
			requested_by: requestedBy,
		} as const;
		const malformed: ReadonlyArray<readonly [unknown, string]> = [
			[validCaptain, "client command invalid"],
			[
				{
					...validCaptain,
					requested_by: { ...requestedBy, actor_id: "actor invalid" },
				},
				"client_bad_actor",
			],
			[
				{
					...validCaptain,
					requested_by: {
						...requestedBy,
						conversation_id: "conversation invalid",
					},
				},
				"client_bad_conversation",
			],
			[
				{
					...validCaptain,
					requested_by: { ...requestedBy, turn_id: "turn invalid" },
				},
				"client_bad_turn",
			],
			[{ ...validCaptain, message_text: " \t " }, "client_blank_captain"],
			[
				{
					kind: "conversation.message.submit",
					message_text: "   ",
					requested_by: requestedBy,
				},
				"client_blank_message",
			],
			[
				{
					kind: "conversation.message.submit",
					message_text: "Proceed",
					mode: "unknown",
					expected_active_turn_id: "turn_active",
					requested_by: requestedBy,
				},
				"client_unknown_mode",
			],
			[
				{
					kind: "graph.preview.confirm",
					graph_id: "graph_42",
					preview_id: "preview invalid",
					preview_hash: "hash_42",
					requested_by: requestedBy,
				},
				"client_bad_preview",
			],
			[
				{
					kind: "graph.preview.confirm",
					graph_id: "graph_42",
					preview_id: "preview_42",
					preview_hash: "hash invalid",
					requested_by: requestedBy,
				},
				"client_bad_hash",
			],
		];

		expect(
			malformed.map(([input, clientCommandId]) =>
				buildProductCommandRequestEnvelope(
					input as ProductCommandRequestInput,
					clientCommandId,
				),
			),
		).toEqual(Array.from({ length: malformed.length }, () => undefined));
	});

	it("[RED A] rejects accessor-backed and reflection-hostile command authority without invoking accessors", () => {
		type RejectionCase = Readonly<{
			label: string;
			input: unknown;
			route: unknown;
			accessorCalls: () => number;
		}>;
		const baseInput = {
			kind: "captain.prompt.submit",
			message_text: "Build it",
			requested_by: { actor_id: "actor_captain" },
		} as const;
		const baseRoute = {
			kind: "captain.prompt.submit",
			session_id: "session_42",
		} as const;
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
		const topLevelText = changingAccessor("Build it", "   ");
		const topLevelInput = { ...baseInput } as Record<string, unknown>;
		Object.defineProperty(topLevelInput, "message_text", {
			enumerable: true,
			configurable: true,
			get: topLevelText.get,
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

		const changingRouteId = changingAccessor("session_42", "session invalid");
		const changingRoute = { kind: "captain.prompt.submit" } as Record<
			string,
			unknown
		>;
		Object.defineProperty(changingRoute, "session_id", {
			enumerable: true,
			configurable: true,
			get: changingRouteId.get,
		});
		const throwingRouteId = changingAccessor(
			"session_42",
			new Error("route second read"),
		);
		const throwingRoute = { kind: "captain.prompt.submit" } as Record<
			string,
			unknown
		>;
		Object.defineProperty(throwingRoute, "session_id", {
			enumerable: true,
			configurable: true,
			get: throwingRouteId.get,
		});

		let optionalCalls = 0;
		const optionalInput = {
			kind: "session.create",
			requested_by: { actor_id: "actor_captain" },
		} as Record<string, unknown>;
		Object.defineProperty(optionalInput, "title", {
			enumerable: true,
			configurable: true,
			get() {
				optionalCalls += 1;
				return "Nimblings";
			},
		});

		let descriptorTrapCalls = 0;
		const hostileInput = new Proxy(
			{ ...baseInput },
			{
				getOwnPropertyDescriptor() {
					descriptorTrapCalls += 1;
					throw new Error("descriptor trap");
				},
			},
		);

		const cases: readonly RejectionCase[] = [
			{
				label: "top-level required text",
				input: topLevelInput,
				route: baseRoute,
				accessorCalls: topLevelText.calls,
			},
			{
				label: "nested changing actor",
				input: { ...baseInput, requested_by: changingRequester },
				route: baseRoute,
				accessorCalls: changingActor.calls,
			},
			{
				label: "nested throwing actor",
				input: { ...baseInput, requested_by: throwingRequester },
				route: baseRoute,
				accessorCalls: throwingActor.calls,
			},
			{
				label: "changing route id",
				input: baseInput,
				route: changingRoute,
				accessorCalls: changingRouteId.calls,
			},
			{
				label: "throwing route id",
				input: baseInput,
				route: throwingRoute,
				accessorCalls: throwingRouteId.calls,
			},
			{
				label: "optional session title",
				input: optionalInput,
				route: { kind: "session.create" },
				accessorCalls: () => optionalCalls,
			},
			{
				label: "hostile descriptor trap",
				input: hostileInput,
				route: baseRoute,
				accessorCalls: () => descriptorTrapCalls,
			},
		];

		for (const candidate of cases) {
			let admitted: unknown;
			let thrown: unknown;
			try {
				admitted = admitProductCommandRequest(
					candidate.input as ProductCommandRequestInput,
					"client_descriptor_safe",
					candidate.route as ProductCommandRouteIdentity,
				);
			} catch (error) {
				thrown = error;
			}
			expect.soft(thrown, `${candidate.label}: total`).toBeUndefined();
			expect.soft(admitted, `${candidate.label}: rejected`).toBeUndefined();
			if (candidate.label !== "hostile descriptor trap") {
				expect
					.soft(candidate.accessorCalls(), `${candidate.label}: accessor calls`)
					.toBe(0);
			}
		}

		const nullPrototypeInput = Object.assign(Object.create(null), baseInput);
		const nullPrototypeRoute = Object.assign(Object.create(null), baseRoute);
		expect(
			admitProductCommandRequest(baseInput, "client_plain_data", baseRoute),
		).toMatchObject({ path: "/sessions/session_42/captain-turns" });
		expect(
			admitProductCommandRequest(
				nullPrototypeInput,
				"client_null_data",
				nullPrototypeRoute,
			),
		).toMatchObject({ path: "/sessions/session_42/captain-turns" });
	});

	it("[RED B] shares 256/257 stable IDs and exact product-command resource boundaries", () => {
		const captainInput = {
			kind: "captain.prompt.submit",
			message_text: "Build it",
			requested_by: { actor_id: "actor_captain" },
		} as const;
		const sessionCreate = {
			kind: "session.create",
			requested_by: { actor_id: "actor_captain" },
		} as const;

		for (const length of [256, 257]) {
			expect(
				admitProductCommandRequest(captainInput, "c".repeat(length), {
					kind: "captain.prompt.submit",
					session_id: "s".repeat(length),
				}),
				`${length}-character stable IDs`,
			).toBeDefined();
		}

		expect(
			[4_095, 4_096, 4_097].map(
				(length) =>
					admitProductCommandRequest(sessionCreate, "c".repeat(length), {
						kind: "session.create",
					}) !== undefined,
			),
		).toEqual([true, true, false]);

		const pathForSessionLength = (length: number) =>
			admitProductCommandRequest(captainInput, "client_path_boundary", {
				kind: "captain.prompt.submit",
				session_id: "s".repeat(length),
			});
		const maxSessionLength = 4_096 - "/sessions//captain-turns".length;
		const below = pathForSessionLength(maxSessionLength - 1);
		const at = pathForSessionLength(maxSessionLength);
		const above = pathForSessionLength(maxSessionLength + 1);
		expect(below?.path).toHaveLength(4_095);
		expect(at?.path).toHaveLength(4_096);
		expect(above).toBeUndefined();
	});

	it("admits Input answers through their shared 256-depth policy instead of generic command snapshot limits", () => {
		const request = (answer: unknown) =>
			admitProductCommandRequest(
				{
					kind: "input.answer",
					answer,
					requested_by: { actor_id: "actor_captain" },
				} as ProductCommandRequestInput,
				"client_input_answer_shape",
				{
					kind: "input.answer",
					session_id: "session_42",
					input_request_id: "input_42",
				},
			);
		const flat = Array.from({ length: 80 }, (_, index) => index);
		const exactDepth = nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH);
		expect(request(flat)?.body.payload.answer).toEqual(flat);
		expect(
			JSON.stringify(request(exactDepth)?.body.payload.answer),
		).toBe(JSON.stringify(exactDepth));
		expect(
			request(nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH + 1)),
		).toBeUndefined();
		expect(() => request(nestedArray(20_000))).not.toThrow();
		expect(request(nestedArray(20_000))).toBeUndefined();

		let hookCalls = 0;
		const hooked = { value: "original" };
		Object.defineProperty(hooked, "toJSON", {
			value() {
				hookCalls += 1;
				return "rewritten";
			},
		});
		expect(request(hooked)).toBeUndefined();
		expect(hookCalls).toBe(0);
	});

	it("fails Input closed without native structured clone while preserving ordinary commands", async () => {
		vi.stubGlobal("structuredClone", undefined);
		vi.resetModules();
		try {
			const contracts = await import("../../../../../webUI/data/productCommandRequestContracts");
			const input = {
				kind: "input.answer",
				answer: "hello",
				requested_by: { actor_id: "actor_captain" },
			} as const;
			const inputRoute = {
				kind: "input.answer",
				session_id: "session_42",
				input_request_id: "input_42",
			} as const;
			expect([
				contracts.admitProductCommandRequest(
					input,
					"client_no_native_clone",
					inputRoute,
				),
				contracts.buildProductCommandPayload(input),
				contracts.buildProductCommandRequestEnvelope(
					input,
					"client_no_native_clone",
				),
			]).toEqual([undefined, undefined, undefined]);

			const captain = {
				kind: "captain.prompt.submit",
				message_text: "Build it",
				requested_by: { actor_id: "actor_captain" },
			} as const;
			expect(contracts.buildProductCommandPayload(captain)).toEqual({
				message_text: "Build it",
				requested_by: { actor_id: "actor_captain" },
			});
		} finally {
			vi.unstubAllGlobals();
			vi.resetModules();
		}
	});

	it("rejects every malformed Input-answer public shape and Proxy before admission", () => {
		const input = {
			kind: "input.answer",
			answer: { environment: "staging", replicas: 2 },
			requested_by: { actor_id: "actor_captain" },
		} as const;
		const route = {
			kind: "input.answer",
			session_id: "session_42",
			input_request_id: "input_42",
		} as const;
		const withExtra = <T extends object>(
			value: T,
			key: string | symbol,
			enumerable: boolean,
		): T => {
			const candidate = Object.assign(
				Object.create(Object.getPrototypeOf(value)),
				value,
			) as T;
			Object.defineProperty(candidate, key, {
				value: "unexpected",
				enumerable,
				configurable: true,
			});
			return candidate;
		};
		const withRequesterExtra = (
			key: string | symbol,
			enumerable: boolean,
		) => ({
			...input,
			requested_by: withExtra(input.requested_by, key, enumerable),
		});

		let answerAccessorCalls = 0;
		const accessorInput = {
			kind: "input.answer",
			requested_by: input.requested_by,
		} as Record<string, unknown>;
		Object.defineProperty(accessorInput, "answer", {
			enumerable: true,
			get() {
				answerAccessorCalls += 1;
				return "must not run";
			},
		});

		let toJsonCalls = 0;
		const callableToJson = { value: "original" };
		Object.defineProperty(callableToJson, "toJSON", {
			value() {
				toJsonCalls += 1;
				return "rewritten";
			},
		});
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const sparse = new Array<unknown>(2);
		sparse[0] = "present";
		const symbolAnswer = { value: "present" };
		Object.defineProperty(symbolAnswer, Symbol("answer-extra"), {
			value: "unexpected",
			enumerable: true,
		});

		let statefulDescriptorReads = 0;
		const statefulProxy = new Proxy(
			{ ...input },
			{
				getOwnPropertyDescriptor(target, key) {
					const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
					if (key === "answer" && descriptor) {
						statefulDescriptorReads += 1;
						return {
							...descriptor,
							value:
								statefulDescriptorReads === 1
									? descriptor.value
									: Number.POSITIVE_INFINITY,
						};
					}
					return descriptor;
				},
			},
		);

		const productCases: ReadonlyArray<readonly [string, unknown]> = [
			["enumerable product extra", withExtra(input, "extra", true)],
			["non-enumerable product extra", withExtra(input, "extra", false)],
			["symbol product extra", withExtra(input, Symbol("extra"), true)],
			["enumerable requester extra", withRequesterExtra("extra", true)],
			["non-enumerable requester extra", withRequesterExtra("extra", false)],
			["symbol requester extra", withRequesterExtra(Symbol("extra"), true)],
			["answer accessor", accessorInput],
			["invalid requester", { ...input, requested_by: { actor_id: "actor invalid" } }],
			["BigInt answer", { ...input, answer: 1n }],
			["undefined answer", { ...input, answer: undefined }],
			["function answer", { ...input, answer: () => undefined }],
			["symbol answer", { ...input, answer: Symbol("answer") }],
			["cyclic answer", { ...input, answer: cyclic }],
			["callable toJSON answer", { ...input, answer: callableToJson }],
			["non-plain answer", { ...input, answer: new Date(0) }],
			["sparse answer", { ...input, answer: sparse }],
			["non-finite answer", { ...input, answer: Number.NaN }],
			["symbol-keyed answer", { ...input, answer: symbolAnswer }],
			["benign product Proxy", new Proxy({ ...input }, {})],
			["stateful product Proxy", statefulProxy],
		];
		for (const [label, candidate] of productCases) {
			expect.soft(
				admitProductCommandRequest(
					candidate as ProductCommandRequestInput,
					"client_input_shape",
					route,
				),
				label,
			).toBeUndefined();
		}

		for (const [label, candidate] of [
			["enumerable route extra", withExtra(route, "extra", true)],
			["non-enumerable route extra", withExtra(route, "extra", false)],
			["symbol route extra", withExtra(route, Symbol("extra"), true)],
			["invalid route id", { ...route, input_request_id: "input invalid" }],
		] as const) {
			expect.soft(
				admitProductCommandRequest(
					input,
					"client_input_route_shape",
					candidate as ProductCommandRouteIdentity,
				),
				label,
			).toBeUndefined();
		}

		expect(answerAccessorCalls).toBe(0);
		expect(toJsonCalls).toBe(0);
		expect(statefulDescriptorReads).toBeGreaterThan(0);
		expect(
			admitProductCommandRequest(
				input,
				"client_input_valid_shape",
				route,
			),
		).toMatchObject({
			path: "/sessions/session_42/input-requests/input_42/answer",
		});
	});

	it("does not re-observe a complete Input shape after its dedicated admission fails", () => {
		const route = {
			kind: "captain.prompt.submit",
			session_id: "session_42",
		} as const;
		const exporters = [
			{
				label: "admitProductCommandRequest",
				invoke: (input: ProductCommandRequestInput) =>
					admitProductCommandRequest(input, "client_complete_switch", route),
			},
			{
				label: "buildProductCommandPayload",
				invoke: (input: ProductCommandRequestInput) =>
					buildProductCommandPayload(input),
			},
			{
				label: "buildProductCommandRequestEnvelope",
				invoke: (input: ProductCommandRequestInput) =>
					buildProductCommandRequestEnvelope(input, "client_complete_switch"),
			},
		] as const;

		for (const exporter of exporters) {
			const inputShape = {
				kind: "input.answer",
				answer: "hello",
				requested_by: { actor_id: "actor_captain" },
			};
			const captainShape = {
				kind: "captain.prompt.submit",
				message_text: "laundered",
				requested_by: { actor_id: "actor_captain" },
			};
			let ownKeyReads = 0;
			let kindDescriptorReads = 0;
			let activeShape: Record<string, unknown> = inputShape;
			const input = new Proxy(
				{},
				{
					ownKeys() {
						ownKeyReads += 1;
						activeShape = ownKeyReads === 1 ? inputShape : captainShape;
						return Reflect.ownKeys(activeShape);
					},
					getOwnPropertyDescriptor(ignoredTarget, key) {
						if (key === "kind") kindDescriptorReads += 1;
						return Reflect.getOwnPropertyDescriptor(activeShape, key);
					},
				},
			) as ProductCommandRequestInput;

			const output = exporter.invoke(input);
			expect.soft(output, `${exporter.label}: rejected`).toBeUndefined();
			expect
				.soft(ownKeyReads, `${exporter.label}: complete observations`)
				.toBe(1);
			expect
				.soft(kindDescriptorReads, `${exporter.label}: kind observations`)
				.toBe(1);
		}
	});

	it("rejects stateful Input discriminant switches across every exported ProductCommand API", () => {
		const route = {
			kind: "input.answer",
			session_id: "session_42",
			input_request_id: "input_42",
		} as const;
		const variants = [
			{
				label: "non-Input then Input",
				kindAt: (observation: number) =>
					observation === 1 ? "captain.message.submit" : "input.answer",
			},
			{
				label: "Input then non-Input",
				kindAt: (observation: number) =>
					observation === 1 ? "input.answer" : "captain.message.submit",
			},
			{
				label: "alternating non-Input/Input",
				kindAt: (observation: number) =>
					observation % 2 === 1
						? "captain.message.submit"
						: "input.answer",
			},
		] as const;
		const exporters = [
			{
				label: "admitProductCommandRequest",
				invoke: (input: ProductCommandRequestInput) =>
					admitProductCommandRequest(input, "client_kind_switch", route),
			},
			{
				label: "buildProductCommandPayload",
				invoke: (input: ProductCommandRequestInput) =>
					buildProductCommandPayload(input),
			},
			{
				label: "buildProductCommandRequestEnvelope",
				invoke: (input: ProductCommandRequestInput) =>
					buildProductCommandRequestEnvelope(input, "client_kind_switch"),
			},
		] as const;

		for (const variant of variants) {
			for (const exporter of exporters) {
				let kindDescriptorReads = 0;
				const source = {
					kind: "input.answer",
					answer: "hello",
					requested_by: { actor_id: "actor_captain" },
				};
				const input = new Proxy(source, {
					getOwnPropertyDescriptor(target, key) {
						const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
						if (key !== "kind" || !descriptor) return descriptor;
						kindDescriptorReads += 1;
						return {
							...descriptor,
							value: variant.kindAt(kindDescriptorReads),
						};
					},
				}) as ProductCommandRequestInput;

				const output = exporter.invoke(input);
				expect.soft(
					output,
					`${variant.label} / ${exporter.label} / kind descriptor reads ${kindDescriptorReads}`,
				).toBeUndefined();
			}
		}
	});

	it("is network-free", () => {
		const source = readFileSync(
			new URL("../../../../../webUI/data/productCommandRequestContracts.ts", import.meta.url),
			"utf8",
		);
		expect(source).not.toMatch(/\bfetch\s*\(/);
		expect(source).not.toContain("command-client");
	});
});

function nestedArray(depth: number): unknown {
	let value: unknown = null;
	for (let index = 0; index < depth; index += 1) value = [value];
	return value;
}
