import { describe, expect, it } from "vitest";

import { sortJson, stableJson } from "../../../../../storage/utils";
import { utf8ByteLength } from "../../../../../core";
import {
	encodeShellDiagnostics,
	SHELL_DIAGNOSTICS_MAX_BYTES,
} from "../../../../../storage/storagePolicy";

describe("SANDBOX-001 bounded normalized admission remediation", () => {
	it("WP06 preserves normalized bytes for lone surrogates in keys and values", () => {
		const value = { "\ud800": "\udc00", pair: "😀" };
		const expected = '{"pair":"😀","\\ud800":"\\udc00"}';
		const encoded = stableJson(value);
		expect(encoded).toBe(expected);
		expect(JSON.parse(encoded)).toEqual(value);
		expect(utf8ByteLength(encoded)).toBe(new TextEncoder().encode(expected).length);
		expect(utf8ByteLength(encoded)).toBe(Buffer.byteLength(encoded, "utf8"));
	});

	it("WP06 applies the Shell diagnostics limit after escaping lone surrogate keys and values", () => {
		const makeValue = (padding: number) => ({ "\ud800": `\udc00${"x".repeat(padding)}` });
		const overhead = new TextEncoder().encode(stableJson(makeValue(0))).length;
		const value = makeValue(SHELL_DIAGNOSTICS_MAX_BYTES - overhead);
		const encoded = encodeShellDiagnostics(value);
		expect(encoded).toBe(stableJson(value));
		expect(JSON.parse(encoded)).toEqual(value);
		expect(new TextEncoder().encode(encoded).length).toBe(SHELL_DIAGNOSTICS_MAX_BYTES);
		expect(utf8ByteLength(encoded)).toBe(Buffer.byteLength(encoded, "utf8"));
		expect(() => encodeShellDiagnostics(makeValue(SHELL_DIAGNOSTICS_MAX_BYTES - overhead + 1))).toThrow(
			`Shell diagnostics are ${SHELL_DIAGNOSTICS_MAX_BYTES + 1} bytes; the maximum is ${SHELL_DIAGNOSTICS_MAX_BYTES} bytes.`,
		);
	});

	it("preserves root and nested JSON special keys in storage normalized bytes", () => {
		const value = JSON.parse(
			'{"prototype":{"__proto__":3},"constructor":{"constructor":2},"__proto__":{"prototype":1}}',
		) as Record<string, unknown>;
		const sorted = sortJson(value) as Record<string, unknown>;

		expect(Object.hasOwn(sorted, "__proto__")).toBe(true);
		expect(Object.hasOwn(sorted, "constructor")).toBe(true);
		expect(Object.hasOwn(sorted, "prototype")).toBe(true);
		expect(
			Object.hasOwn(sorted.prototype as object, "__proto__"),
		).toBe(true);
		expect(stableJson(value)).toBe(
			'{"__proto__":{"prototype":1},"constructor":{"constructor":2},"prototype":{"__proto__":3}}',
		);
		expect(stableJson(value)).not.toBe(stableJson({}));
	});

	it("R12 preserves supported stableJson bytes and rejects ambient non-JSON hooks", () => {
		type MatrixCase = {
			name: string;
			value(): unknown;
			expected: string;
		};
		const sparse = new Array<unknown>(3);
		sparse[1] = "middle";
		const undefinedArray = [undefined, () => "ignored", Symbol("ignored")];
		const omittedRecord = {
			kept: 1,
			undefinedValue: undefined,
			functionValue: () => "ignored",
			symbolValue: Symbol("ignored"),
		};
		const shared = { a: 1 };
		const specialRecord = JSON.parse(
			'{"constructor":2,"normal":4,"prototype":3,"__proto__":{"polluted":"no"}}',
		);
		const specialPrimitive = JSON.parse('{"a":1,"__proto__":7}');
		const nullPrototypeRecord = Object.assign(Object.create(null), {
			z: 1,
			a: 2,
		});
		const supported: MatrixCase[] = [
			{ name: "null", value: () => null, expected: "null" },
			{ name: "true", value: () => true, expected: "true" },
			{ name: "false", value: () => false, expected: "false" },
			{ name: "string", value: () => "alpha", expected: '"alpha"' },
			{
				name: "escaped_string",
				value: () => "line\n\"quoted\"",
				expected: '"line\\n\\"quoted\\""',
			},
			{ name: "zero", value: () => 0, expected: "0" },
			{ name: "negative_zero", value: () => -0, expected: "0" },
			{ name: "positive_integer", value: () => 42, expected: "42" },
			{ name: "negative_fraction", value: () => -2.5, expected: "-2.5" },
			{ name: "nan", value: () => Number.NaN, expected: "null" },
			{ name: "positive_infinity", value: () => Infinity, expected: "null" },
			{ name: "negative_infinity", value: () => -Infinity, expected: "null" },
			{ name: "empty_array", value: () => [], expected: "[]" },
			{
				name: "primitive_array",
				value: () => [1, "two", false, null],
				expected: '[1,"two",false,null]',
			},
			{
				name: "nested_arrays",
				value: () => [[3, 2], [1]],
				expected: "[[3,2],[1]]",
			},
			{
				name: "sparse_array",
				value: () => sparse,
				expected: '[null,"middle",null]',
			},
			{
				name: "array_undefined_function_symbol",
				value: () => undefinedArray,
				expected: "[null,null,null]",
			},
			{ name: "empty_record", value: () => ({}), expected: "{}" },
			{
				name: "ordinary_record_sorted",
				value: () => ({ z: 1, a: 2, m: 3 }),
				expected: '{"a":2,"m":3,"z":1}',
			},
			{
				name: "integer_like_keys",
				value: () => ({ b: 2, 10: "ten", 2: "two", a: 1 }),
				expected: '{"2":"two","10":"ten","a":1,"b":2}',
			},
			{
				name: "nested_record_array",
				value: () => ({ z: [{ y: 2, x: 1 }], a: { d: 4, c: 3 } }),
				expected: '{"a":{"c":3,"d":4},"z":[{"x":1,"y":2}]}',
			},
			{
				name: "record_json_omissions",
				value: () => omittedRecord,
				expected: '{"kept":1}',
			},
			{
				name: "shared_noncyclic_alias",
				value: () => [shared, shared],
				expected: '[{"a":1},{"a":1}]',
			},
			{
				name: "special_proto_constructor_prototype_keys",
				value: () => specialRecord,
				expected:
					'{"__proto__":{"polluted":"no"},"constructor":2,"normal":4,"prototype":3}',
			},
			{
				name: "special_proto_primitive_key",
				value: () => specialPrimitive,
				expected: '{"__proto__":7,"a":1}',
			},
			{
				name: "null_prototype_insertion_order",
				value: () => nullPrototypeRecord,
				expected: '{"z":1,"a":2}',
			},
		];

		const invalid: MatrixCase[] = [
			{
				name: "plain_self_cycle",
				value: () => {
					const value: Record<string, unknown> = {};
					value.self = value;
					return value;
				},
				expected: "TypeError:stableJson does not support cyclic values.",
			},
			{
				name: "array_self_cycle",
				value: () => {
					const value: unknown[] = [];
					value.push(value);
					return value;
				},
				expected: "TypeError:stableJson does not support cyclic values.",
			},
			{
				name: "nested_cycle",
				value: () => {
					const child: Record<string, unknown> = {};
					const root = { child };
					child.root = root;
					return root;
				},
				expected: "TypeError:stableJson does not support cyclic values.",
			},
			{
				name: "bigint_top",
				value: () => 1n,
				expected: "TypeError:stableJson does not support BigInt values.",
			},
			{
				name: "bigint_object",
				value: () => ({ value: 1n }),
				expected: "TypeError:stableJson does not support BigInt values.",
			},
			{
				name: "bigint_array",
				value: () => [1n],
				expected: "TypeError:stableJson does not support BigInt values.",
			},
			{
				name: "undefined_root",
				value: () => undefined,
				expected: "TypeError:stableJson does not support this root value.",
			},
			{
				name: "function_root",
				value: () => () => "unsupported",
				expected: "TypeError:stableJson does not support this root value.",
			},
			{
				name: "symbol_root",
				value: () => Symbol("unsupported"),
				expected: "TypeError:stableJson does not support this root value.",
			},
		];

		let hookCalls = 0;
		const inheritedToJsonPrototype = {
			toJSON() {
				hookCalls += 1;
				return { converted: true };
			},
		};
		const boxedNumber = new Number(7);
		Object.defineProperty(boxedNumber, "valueOf", {
			value() {
				hookCalls += 1;
				return 7;
			},
		});
		const boxedBoolean = new Boolean(false);
		Object.defineProperty(boxedBoolean, "valueOf", {
			value() {
				hookCalls += 1;
				return false;
			},
		});
		const boxedString = new String("ab");
		Object.defineProperty(boxedString, "valueOf", {
			value() {
				hookCalls += 1;
				return "ab";
			},
		});
		const nonJson: MatrixCase[] = [
			{
				name: "date_valid",
				value: () => new Date("2026-07-05T00:00:00.000Z"),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "date_invalid",
				value: () => new Date(Number.NaN),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "boxed_number",
				value: () => boxedNumber,
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "boxed_boolean",
				value: () => boxedBoolean,
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "boxed_string",
				value: () => boxedString,
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "custom_prototype_data",
				value: () => Object.assign(Object.create({ inherited: true }), { z: 1, a: 2 }),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "inherited_toJSON",
				value: () =>
					Object.assign(Object.create(inheritedToJsonPrototype), { data: "raw" }),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "own_custom_toJSON",
				value: () => {
					const value = Object.assign(Object.create({ custom: true }), {
						data: "raw",
					});
					Object.defineProperty(value, "toJSON", {
						enumerable: true,
						value() {
							hookCalls += 1;
							return { converted: true };
						},
					});
					return value;
				},
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "plain_own_toJSON",
				value: () => ({
					data: "raw",
					toJSON() {
						hookCalls += 1;
						return { converted: true };
					},
				}),
				expected: "TypeError:stableJson does not support custom toJSON values.",
			},
			{
				name: "uint8_array",
				value: () => new Uint8Array([2, 1]),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "regexp",
				value: () => /r12/u,
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "map",
				value: () => new Map([["a", 1]]),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
			{
				name: "set",
				value: () => new Set([1]),
				expected:
					"TypeError:stableJson only supports arrays, ordinary records, and null-prototype records.",
			},
		];

		const objectToJsonDescriptor = Object.getOwnPropertyDescriptor(
			Object.prototype,
			"toJSON",
		);
		const arrayToJsonDescriptor = Object.getOwnPropertyDescriptor(
			Array.prototype,
			"toJSON",
		);
		const dateToJsonDescriptor = Object.getOwnPropertyDescriptor(
			Date.prototype,
			"toJSON",
		);
		const actual = new Map<string, string>();
		try {
			Object.defineProperty(Object.prototype, "toJSON", {
				configurable: true,
				value() {
					hookCalls += 1;
					return { ambient: "object" };
				},
			});
			Object.defineProperty(Array.prototype, "toJSON", {
				configurable: true,
				value() {
					hookCalls += 1;
					return { ambient: "array" };
				},
			});
			Object.defineProperty(Date.prototype, "toJSON", {
				...dateToJsonDescriptor,
				value() {
					hookCalls += 1;
					return "ambient-date";
				},
			});
			for (const testCase of [...supported, ...invalid, ...nonJson]) {
				try {
					actual.set(testCase.name, stableJson(testCase.value()));
				} catch (error) {
					const normalized = error as { name?: unknown; message?: unknown };
					actual.set(
						testCase.name,
						`${String(normalized.name)}:${String(normalized.message)}`,
					);
				}
			}
		} finally {
			for (const [target, descriptor] of [
				[Object.prototype, objectToJsonDescriptor],
				[Array.prototype, arrayToJsonDescriptor],
				[Date.prototype, dateToJsonDescriptor],
			] as const) {
				if (descriptor) Object.defineProperty(target, "toJSON", descriptor);
				else delete (target as { toJSON?: unknown }).toJSON;
			}
		}

		expect(supported).toHaveLength(26);
		expect(invalid).toHaveLength(9);
		expect(nonJson).toHaveLength(13);
		expect(actual.size).toBe(48);
		for (const testCase of [...supported, ...invalid, ...nonJson]) {
			expect(actual.get(testCase.name), testCase.name).toBe(testCase.expected);
		}
		expect(hookCalls).toBe(0);
		expect(Object.getPrototypeOf(nullPrototypeRecord)).toBeNull();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});
