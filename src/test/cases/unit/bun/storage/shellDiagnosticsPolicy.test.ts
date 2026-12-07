import { describe, expect, it } from "vitest";

import { settleManagedShell } from "../../../../../storage";
import {
	encodeShellDiagnostics,
	SHELL_DIAGNOSTICS_MAX_BYTES,
	SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES,
	SHELL_DIAGNOSTICS_MAX_DEPTH,
	SHELL_DIAGNOSTICS_MAX_NODES,
	PayloadAdmissionError,
} from "../../../../../storage/storagePolicy";
import type { JsonValue } from "../../../../../core";
import type { SessionDbHandle } from "../../../../../storage/types";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("durable Shell diagnostics admission", () => {
	it("rejects every non-finite numeric position without hooks and preserves finite JSON exactly", () => {
		const finiteCases: JsonValue[] = [
			0,
			-17,
			42.5,
			Number.MAX_VALUE,
			null,
			{ value: 12.25, nested: [Number.MAX_SAFE_INTEGER, null] },
		];
		for (const value of finiteCases) {
			expect(JSON.parse(encodeShellDiagnostics(value))).toEqual(value);
		}

		for (const [name, value] of [
			["root NaN", Number.NaN],
			["root positive Infinity", Number.POSITIVE_INFINITY],
			["root negative Infinity", Number.NEGATIVE_INFINITY],
			["object NaN", { value: Number.NaN }],
			["object positive Infinity", { value: Number.POSITIVE_INFINITY }],
			["object negative Infinity", { value: Number.NEGATIVE_INFINITY }],
			["array NaN", [Number.NaN]],
			["array positive Infinity", [Number.POSITIVE_INFINITY]],
			["array negative Infinity", [Number.NEGATIVE_INFINITY]],
		] as const) {
			expectAdmissionCode(value as never, "shell_diagnostics_invalid", name);
		}

		let getterCalls = 0;
		const accessor = {};
		Object.defineProperty(accessor, "value", {
			enumerable: true,
			get() {
				getterCalls += 1;
				return Number.NaN;
			},
		});
		let toJsonCalls = 0;
		const callableToJson = { value: Number.NaN };
		Object.defineProperty(callableToJson, "toJSON", {
			value() {
				toJsonCalls += 1;
				return { value: null };
			},
		});
		expectAdmissionCode(accessor as never, "shell_diagnostics_invalid");
		expectAdmissionCode(callableToJson as never, "shell_diagnostics_invalid");
		expect(getterCalls).toBe(0);
		expect(toJsonCalls).toBe(0);
	});

	it("enforces exact UTF-8 byte, depth, node, and container boundaries before recursive encoding", () => {
		const below = payloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES - 1);
		const exact = payloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES);
		const over = payloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES + 1);
		expect(Buffer.byteLength(encodeShellDiagnostics(below))).toBe(
			SHELL_DIAGNOSTICS_MAX_BYTES - 1,
		);
		expect(Buffer.byteLength(encodeShellDiagnostics(exact))).toBe(
			SHELL_DIAGNOSTICS_MAX_BYTES,
		);
		expectAdmissionCode(over, "shell_diagnostics_too_large");

		const unicode = unicodePayloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES);
		expect(Buffer.byteLength(encodeShellDiagnostics(unicode))).toBe(
			SHELL_DIAGNOSTICS_MAX_BYTES,
		);
		expect(JSON.parse(encodeShellDiagnostics(unicode))).toEqual(unicode);

		const exactDepth = nestedArray(SHELL_DIAGNOSTICS_MAX_DEPTH);
		expect(JSON.parse(encodeShellDiagnostics(exactDepth))).toEqual(exactDepth);
		expectAdmissionCode(
			nestedArray(SHELL_DIAGNOSTICS_MAX_DEPTH + 1),
			"shell_diagnostics_too_deep",
		);
		// This would overflow a recursive pre-validator; the iterative admission
		// stops at the same policy boundary before normalized serialization.
		expectAdmissionCode(
			nestedArray(50_000),
			"shell_diagnostics_too_deep",
		);

		const exactNodes = diagnosticsWithNodeCount(SHELL_DIAGNOSTICS_MAX_NODES);
		expect(JSON.parse(encodeShellDiagnostics(exactNodes))).toEqual(exactNodes);
		expectAdmissionCode(
			diagnosticsWithNodeCount(SHELL_DIAGNOSTICS_MAX_NODES + 1),
			"shell_diagnostics_too_many_nodes",
		);

		const exactContainer = new Array<JsonValue>(
			SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES,
		).fill(null);
		expect(JSON.parse(encodeShellDiagnostics(exactContainer))).toEqual(
			exactContainer,
		);
		expectAdmissionCode(
			new Array<JsonValue>(
				SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES + 1,
			).fill(null),
			"shell_diagnostics_container_too_large",
		);
	});

	it("captures one immutable first observation from stateful descriptors and containers", () => {
		const statefulCases: ReadonlyArray<
			readonly [string, JsonValue, JsonValue]
		> = [
			["finite to non-finite", 1, Number.POSITIVE_INFINITY as never],
			[
				"encoded size growth",
				{ payload: "small" },
				payloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES + 1),
			],
			[
				"depth growth",
				["shallow"],
				nestedArray(SHELL_DIAGNOSTICS_MAX_DEPTH + 1),
			],
			[
				"node growth",
				["small"],
				diagnosticsWithNodeCount(SHELL_DIAGNOSTICS_MAX_NODES + 1),
			],
			[
				"container growth",
				["small"],
				new Array<JsonValue>(
					SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES + 1,
				).fill(null),
			],
		];
		for (const [label, first, later] of statefulCases) {
			let descriptorReads = 0;
			const candidate = new Proxy(
				{ value: first },
				{
					getOwnPropertyDescriptor(target, key) {
						const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
						if (key !== "value" || !descriptor) return descriptor;
						descriptorReads += 1;
						return {
							...descriptor,
							value: descriptorReads <= 3 ? first : later,
						};
					},
				},
			);
			expect(
				JSON.parse(encodeShellDiagnostics(candidate as never)),
				label,
			).toEqual({ value: first });
			expect(descriptorReads, `${label}: descriptor reads`).toBe(1);
		}

		let ownKeyReads = 0;
		const growingTarget: Record<string, JsonValue> = { first: "retained" };
		for (let index = 0; index < 32; index += 1) {
			growingTarget[`later_${index}`] = index;
		}
		const growingKeys = new Proxy(growingTarget, {
			ownKeys(target) {
				ownKeyReads += 1;
				return ownKeyReads === 1 ? ["first"] : Reflect.ownKeys(target);
			},
		});
		expect(JSON.parse(encodeShellDiagnostics(growingKeys))).toEqual({
			first: "retained",
		});
		expect(ownKeyReads).toBe(1);

		expect(
			JSON.parse(
				encodeShellDiagnostics({
					kept: "value",
					omittedUndefined: undefined,
					omittedFunction: () => undefined,
					omittedSymbol: Symbol("omitted"),
					array: [undefined, () => undefined, Symbol("omitted"), "kept"],
				} as never),
			),
		).toEqual({ kept: "value", array: [null, null, null, "kept"] });
	});

	it("stores accepted JSON exactly and rejects an active terminal write without changing Shell, Operation, or Events", async () => {
		const acceptedDb = await managedShell("accepted", "process_accepted");
		const exact = unicodePayloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES);
		expect(
			settleManagedShell(acceptedDb, {
				process_ref: "process_accepted",
				outcome: "success",
				exit_code: 0,
				timed_out: false,
				diagnostics: exact,
			}),
		).toMatchObject({ kind: "settled" });
		const stored = acceptedDb.sqlite
			.prepare(
				"SELECT diagnostics_json FROM shell_processes WHERE process_ref=?",
			)
			.get("process_accepted") as { diagnostics_json: string };
		expect(Buffer.byteLength(stored.diagnostics_json)).toBe(
			SHELL_DIAGNOSTICS_MAX_BYTES,
		);
		expect(JSON.parse(stored.diagnostics_json)).toEqual(exact);

		const rejectedDb = await managedShell("rejected", "process_rejected");
		const before = shellTerminalStructure(rejectedDb, "process_rejected");
		expect(() =>
			settleManagedShell(rejectedDb, {
				process_ref: "process_rejected",
				outcome: "failure",
				exit_code: 7,
				timed_out: false,
				diagnostics: payloadAtEncodedBytes(
					SHELL_DIAGNOSTICS_MAX_BYTES + 1,
				),
			}),
		).toThrowError(
			expect.objectContaining({ code: "shell_diagnostics_too_large" }),
		);
		expect(shellTerminalStructure(rejectedDb, "process_rejected")).toEqual(
			before,
		);
	});

	it("rolls back non-finite diagnostics for every active terminal outcome family", async () => {
		for (const [index, outcome] of (
			["success", "failure", "unknown"] as const
		).entries()) {
			const processRef = `process_nonfinite_${outcome}`;
			const candidate = await managedShell(`nonfinite_${index}`, processRef);
			const before = shellTerminalStructure(candidate, processRef);
			expect(() =>
				settleManagedShell(candidate, {
					process_ref: processRef,
					outcome,
					exit_code: outcome === "success" ? 0 : 1,
					timed_out: false,
					diagnostics: { value: Number.POSITIVE_INFINITY } as never,
				}),
			).toThrowError(
				expect.objectContaining({ code: "shell_diagnostics_invalid" }),
			);
			expect(shellTerminalStructure(candidate, processRef)).toEqual(before);
		}
	});

	it("settles one stateful first observation and atomically rejects an invalid first observation", async () => {
		const acceptedDb = await managedShell(
			"stateful_accepted",
			"process_stateful_accepted",
		);
		let acceptedReads = 0;
		const acceptedDiagnostics = new Proxy(
			{ value: 1 },
			{
				getOwnPropertyDescriptor(target, key) {
					const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
					if (key !== "value" || !descriptor) return descriptor;
					acceptedReads += 1;
					return {
						...descriptor,
						value: acceptedReads <= 3 ? 1 : Number.POSITIVE_INFINITY,
					};
				},
			},
		);
		expect(
			settleManagedShell(acceptedDb, {
				process_ref: "process_stateful_accepted",
				outcome: "failure",
				exit_code: 7,
				timed_out: false,
				diagnostics: acceptedDiagnostics as never,
			}),
		).toMatchObject({ kind: "settled" });
		expect(acceptedReads).toBe(1);
		expect(
			acceptedDb.sqlite
				.prepare(
					"SELECT diagnostics_json FROM shell_processes WHERE process_ref=?",
				)
				.get("process_stateful_accepted"),
		).toEqual({ diagnostics_json: '{"value":1}' });

		const rejectedDb = await managedShell(
			"stateful_rejected",
			"process_stateful_rejected",
		);
		const before = shellTerminalStructure(
			rejectedDb,
			"process_stateful_rejected",
		);
		let rejectedReads = 0;
		const rejectedDiagnostics = new Proxy(
			{ value: 1 },
			{
				getOwnPropertyDescriptor(target, key) {
					const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
					if (key !== "value" || !descriptor) return descriptor;
					rejectedReads += 1;
					return {
						...descriptor,
						value:
							rejectedReads === 1 ? Number.NEGATIVE_INFINITY : 1,
					};
				},
			},
		);
		expect(() =>
			settleManagedShell(rejectedDb, {
				process_ref: "process_stateful_rejected",
				outcome: "unknown",
				exit_code: 1,
				timed_out: false,
				diagnostics: rejectedDiagnostics as never,
			}),
		).toThrowError(
			expect.objectContaining({ code: "shell_diagnostics_invalid" }),
		);
		expect(rejectedReads).toBe(1);
		expect(
			shellTerminalStructure(rejectedDb, "process_stateful_rejected"),
		).toEqual(before);
	});

	it("backs the runtime ceiling with the same Fresh schema UTF-8 byte CHECK", async () => {
		const exactDb = await managedShell("schema_exact", "process_schema_exact");
		const exact = encodeShellDiagnostics(
			payloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES),
		);
		expect(() =>
			exactDb.sqlite
				.prepare(
					"UPDATE shell_processes SET diagnostics_json=? WHERE process_ref=?",
				)
				.run(exact, "process_schema_exact"),
		).not.toThrow();

		const overDb = await managedShell("schema_over", "process_schema_over");
		const over = JSON.stringify(
			payloadAtEncodedBytes(SHELL_DIAGNOSTICS_MAX_BYTES + 1),
		);
		expect(Buffer.byteLength(over)).toBe(SHELL_DIAGNOSTICS_MAX_BYTES + 1);
		expect(() =>
			overDb.sqlite
				.prepare(
					"UPDATE shell_processes SET diagnostics_json=? WHERE process_ref=?",
				)
				.run(over, "process_schema_over"),
		).toThrow();
		expect(
			overDb.sqlite
				.prepare(
					"SELECT diagnostics_json FROM shell_processes WHERE process_ref=?",
				)
				.get("process_schema_over"),
		).toEqual({ diagnostics_json: null });
	});
});

function payloadAtEncodedBytes(bytes: number): JsonValue {
	const emptyBytes = Buffer.byteLength('{"payload":""}');
	return { payload: "x".repeat(bytes - emptyBytes) };
}

function unicodePayloadAtEncodedBytes(bytes: number): JsonValue {
	const emptyBytes = Buffer.byteLength('{"payload":""}');
	const contentBytes = bytes - emptyBytes;
	const emojiCount = Math.floor(contentBytes / 4);
	return {
		payload: "🙂".repeat(emojiCount) + "x".repeat(contentBytes - emojiCount * 4),
	};
}

function nestedArray(depth: number): JsonValue {
	let value: JsonValue = null;
	for (let index = 0; index < depth; index += 1) value = [value];
	return value;
}

function diagnosticsWithNodeCount(nodes: number): JsonValue {
	if (nodes < 1) throw new Error("A JSON value has at least one node.");
	const root: JsonValue[] = [];
	let remaining = nodes - 1;
	while (remaining > 0) {
		const childNodes = Math.min(4, remaining);
		root.push(new Array<JsonValue>(childNodes - 1).fill(null));
		remaining -= childNodes;
	}
	return root;
}

function expectAdmissionCode(
	value: JsonValue,
	code: string,
	label = code,
): void {
	try {
		encodeShellDiagnostics(value);
		throw new Error(`Expected Shell diagnostics admission ${code}.`);
	} catch (error) {
		expect(error, label).toBeInstanceOf(PayloadAdmissionError);
		expect(error, label).toMatchObject({ code });
	}
}

async function managedShell(
	suffix: string,
	processRef: string,
): Promise<SessionDbHandle> {
	const db = await openTempSessionDb();
	await appendManagedAsyncShellProcessRow(db, {
		suffix,
		operationId: `tool_${suffix}`,
		processRef,
	});
	return db;
}

function shellTerminalStructure(
	db: SessionDbHandle,
	processRef: string,
): Readonly<Record<string, unknown>> {
	return {
		shell: db.sqlite
			.prepare("SELECT * FROM shell_processes WHERE process_ref=?")
			.get(processRef),
		operation: db.sqlite
			.prepare("SELECT * FROM operations WHERE operation_id=?")
			.get(processRef),
		events: db.sqlite
			.prepare(
				"SELECT * FROM events WHERE operation_id=? ORDER BY event_seq",
			)
			.all(processRef),
		toolInvocations: db.sqlite
			.prepare("SELECT * FROM tool_invocations ORDER BY rowid")
			.all(),
		turns: db.sqlite.prepare("SELECT * FROM turns ORDER BY rowid").all(),
		nodeRuns: db.sqlite.prepare("SELECT * FROM node_runs ORDER BY rowid").all(),
		flowRuns: db.sqlite.prepare("SELECT * FROM flow_runs ORDER BY rowid").all(),
	};
}
