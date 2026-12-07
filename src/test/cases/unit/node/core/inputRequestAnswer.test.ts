import { describe, expect, it } from "vitest";

import {
	admitInputRequestAnswer,
	INPUT_REQUEST_ANSWER_MAX_BYTES,
	INPUT_REQUEST_ANSWER_MAX_DEPTH,
	INPUT_REQUEST_ANSWER_MAX_NODES,
} from "../../../../../core";

describe("Input request answer admission", () => {
	it("refuses a blank answer so an accidental submit cannot resume the Flow with nothing", () => {
		for (const blank of ["", "   ", "\n\t"]) {
			const admission = admitInputRequestAnswer(blank);
			expect(admission.ok).toBe(false);
			if (!admission.ok) {
				expect(admission.code).toBe("invalid_answer");
				expect(admission.message).toContain("Enter an answer");
			}
		}
		expect(admitInputRequestAnswer(" yes ").ok).toBe(true);
	});
	it("admits every JSON kind, a flat answer beyond Web's generic snapshot fence, and exact resource boundaries", () => {
		const flat = Array.from({ length: 80 }, (_, index) => index);
		const cases: ReadonlyArray<readonly [string, unknown]> = [
			["object", { region: "cn", replicas: 2 }],
			["array", [1, "two", false]],
			["string", "answer"],
			["number", 42.5],
			["boolean", true],
			["null", null],
			["flat beyond generic snapshot nodes", flat],
			["depth 256", nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH)],
		];

		for (const [name, value] of cases) {
			const admission = admitInputRequestAnswer(value);
			expect(admission.ok, name).toBe(true);
			if (admission.ok) {
				expect(JSON.parse(admission.encoded_json), name).toEqual(value);
			}
		}

		const exact = unicodeStringAtEncodedBytes(INPUT_REQUEST_ANSWER_MAX_BYTES);
		const over = `${exact}x`;
		expect(new TextEncoder().encode(JSON.stringify(exact))).toHaveLength(
			INPUT_REQUEST_ANSWER_MAX_BYTES,
		);
		expect(admitInputRequestAnswer(exact)).toMatchObject({
			ok: true,
			encoded_bytes: INPUT_REQUEST_ANSWER_MAX_BYTES,
		});
		expect(admitInputRequestAnswer(over)).toMatchObject({
			ok: false,
			code: "answer_too_large",
		});
	});

	it("rejects over-depth and hostile structures iteratively with stable actionable codes and no hook execution", () => {
		expect(
			admitInputRequestAnswer(
				nestedArray(INPUT_REQUEST_ANSWER_MAX_DEPTH + 1),
			),
		).toMatchObject({
			ok: false,
			code: "answer_too_deep",
			message: `Input request answer exceeds the maximum depth of ${INPUT_REQUEST_ANSWER_MAX_DEPTH}.`,
		});

		const hostileDepth = nestedArray(20_000);
		expect(() => admitInputRequestAnswer(hostileDepth)).not.toThrow();
		expect(admitInputRequestAnswer(hostileDepth)).toMatchObject({
			ok: false,
			code: "answer_too_deep",
		});

		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		let getterCalls = 0;
		const accessor = {};
		Object.defineProperty(accessor, "value", {
			enumerable: true,
			get() {
				getterCalls += 1;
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
		const sparse: unknown[] = [];
		sparse.length = 1;
		const symbolKey = Symbol("hidden");
		const withSymbolKey = { ok: true } as Record<PropertyKey, unknown>;
		withSymbolKey[symbolKey] = "omitted";

		const invalidCases: ReadonlyArray<readonly [string, unknown]> = [
			["NaN", Number.NaN],
			["positive Infinity", Number.POSITIVE_INFINITY],
			["negative Infinity", Number.NEGATIVE_INFINITY],
			["BigInt", BigInt(1)],
			["undefined root", undefined],
			["function root", () => undefined],
			["symbol root", Symbol("root")],
			["cycle", cycle],
			["accessor", accessor],
			["callable toJSON", callableToJson],
			["non-plain object", new Date(0)],
			["nested undefined", { value: undefined }],
			["nested function", [() => undefined]],
			["nested symbol", { value: Symbol("value") }],
			["sparse array", sparse],
			["symbol-keyed value", withSymbolKey],
		];

		for (const [name, value] of invalidCases) {
			expect(() => admitInputRequestAnswer(value), name).not.toThrow();
			expect(admitInputRequestAnswer(value), name).toMatchObject({
				ok: false,
				code: "invalid_answer",
			});
		}
		expect(getterCalls).toBe(0);
		expect(toJsonCalls).toBe(0);
	});

	it("uses a node fence above normally byte-admissible JSON before serialization", () => {
		const tooManyNodes = new Array<null>(
			INPUT_REQUEST_ANSWER_MAX_NODES,
		).fill(null);
		expect(admitInputRequestAnswer(tooManyNodes)).toMatchObject({
			ok: false,
			code: "answer_too_many_nodes",
		});
	});
});

function nestedArray(depth: number): unknown {
	let value: unknown = null;
	for (let index = 0; index < depth; index += 1) value = [value];
	return value;
}

function unicodeStringAtEncodedBytes(bytes: number): string {
	const contentBytes = bytes - 2;
	const emojiCount = Math.floor(contentBytes / 4);
	return "🙂".repeat(emojiCount) + "x".repeat(contentBytes - emojiCount * 4);
}
