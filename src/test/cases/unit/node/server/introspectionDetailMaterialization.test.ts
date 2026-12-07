import { describe, expect, it } from "vitest";
import type { JsonValue } from "../../../../../core";
import { materializeIntrospection } from "../../../../../server/operations/introspectionDetailMaterialization";

const envelope = (data: JsonValue) => ({
	kind: "introspection.result",
	domain: "query",
	view: "tools",
	snapshot_event_seq: 47,
	data,
});
describe("Behavioral Introspection detail materialization", () => {
	it("preserves selected bodies past the generic string/depth limit and original model text", () => {
		let value: JsonValue = { null: null, false: false, zero: 0, empty: "" };
		for (let i = 0; i < 12; i++) value = { child: value };
		const text = `${"line\n".repeat(6000)}tail-marker`;
		const data = {
			content: { available: true, value },
			text: { available: true, value: text },
		};
		const result = materializeIntrospection(envelope(data), text);
		expect(result?.result?.data).toEqual(data);
		expect(result?.model_text).toBe(text);
	});
	it("shows workspace paths and credential-shaped values as saved", () => {
		const result = materializeIntrospection(
			envelope({
				project_root: "/work/project",
				content: {
					value: { api_key: "secret", nested: { ordinary: "value" } },
				},
			}),
			"api_key=secret\nroot: /work/project",
		);
		expect(result?.result?.data).toEqual({
			project_root: "/work/project",
			content: {
				value: { api_key: "secret", nested: { ordinary: "value" } },
			},
		});
		expect(result?.model_text).toBe("api_key=secret\nroot: /work/project");
	});
	it("keeps tool budget metadata and does not invent missing saved model text", () => {
		const output = {
			max_output_tokens: 10000,
			estimated_tokens: 48,
			selection_complete: false,
		};
		const result = materializeIntrospection(
			{ ...envelope({ items: [], returned: 0, complete: true }), output },
			undefined,
		);
		expect(result?.result?.output).toEqual(output);
		expect(result?.model_text).toBeUndefined();
	});
	it("leaves legacy result formats to their existing renderer", () => {
		expect(
			materializeIntrospection(
				{ query_kind: "operations", evidence: [] },
				"legacy actual text",
			),
		).toBeUndefined();
		expect(
			materializeIntrospection(
				{ ...envelope({}), domain: "unexpected" },
				"text",
			),
		).toBeUndefined();
	});
});
