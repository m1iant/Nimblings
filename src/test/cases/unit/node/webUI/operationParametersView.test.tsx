import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { OperationParameters } from "../../../../../webUI/operations/pageOperation";

/** The rendered markup of each parameter's value, by name (no DOM library is installed). */
function render(parameters: Parameters<typeof OperationParameters>[0]["parameters"]): Map<string, string> {
	const html = renderToStaticMarkup(createElement(OperationParameters, { sessionId: "session_parameters", parameters, openTab: () => undefined }));
	return new Map([...html.matchAll(/<dt>([^<]*)<\/dt><dd>([\s\S]*?)<\/dd><\/div>/g)].map((match) => [match[1], match[2]]));
}

function valueOf(values: Map<string, string>, name: string): string {
	const value = values.get(name);
	if (value === undefined) throw new Error(`no value for ${name}`);
	return value;
}

describe("Operation Parameters values", () => {
	it("keeps the empty string, null, the text \"null\" and the text \"(empty)\" apart", () => {
		const document = render([
			{ name: "label", value: "" },
			{ name: "note", value: null },
			{ name: "reason", value: "null" },
			{ name: "placeholder", value: "(empty)" },
		]);
		expect(valueOf(document, "label")).toContain('data-value-marker="empty"');
		expect(valueOf(document, "note")).toContain('data-value-marker="null"');
		expect(valueOf(document, "reason")).toBe('<span class="operation-parameter-text string">null</span>');
		expect(valueOf(document, "placeholder")).toBe('<span class="operation-parameter-text string">(empty)</span>');
	});

	it("shows a string that holds JSON as that JSON, marked as a string", () => {
		const document = render([{ name: "settings", value: "{\"depth\":2}" }, { name: "env", value: { MODE: "fast" } }]);
		const settings = valueOf(document, "settings");
		expect(settings).toContain('class="json-tree"');
		expect(settings).toContain("value-string-json");
		const env = valueOf(document, "env");
		expect(env).toContain('class="json-tree"');
		expect(env).not.toContain("value-string-json");
	});

	it("shows numbers, booleans and paths as written, and a spawn target as a link", () => {
		const document = render([
			{ name: "timeout_ms", value: 30000 },
			{ name: "hidden", value: false },
			{ name: "cwd", value: "/tmp/project/sub dir" },
			{ name: "target", value: "Teammate Tester", link: { kind: "teammate", teammate_id: "tester", name: "Tester" } },
		]);
		expect(valueOf(document, "timeout_ms")).toBe('<span class="operation-parameter-text number">30000</span>');
		expect(valueOf(document, "hidden")).toBe('<span class="operation-parameter-text boolean">false</span>');
		expect(valueOf(document, "cwd")).toBe('<span class="operation-parameter-text string">/tmp/project/sub dir</span>');
		expect(valueOf(document, "target")).toMatch(/<button[^>]*>Teammate Tester<\/button>/);
	});
});
