import { describe, expect, it } from "vitest";
import {
	inputRequestQuestion,
	parseQuestionnaireArguments,
	questionnaireAnswerFromChoices,
	questionnaireAnswerText,
	questionnaireMarkdown,
	type QuestionnaireQuestion,
} from "../../../../../core";
import { createToolInvocationService, createToolRegistry } from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { userInputRequestHandler } from "../../../../../tools/builtins/frameworkTools";

const color: QuestionnaireQuestion = {
	id: "color",
	header: "Color",
	question: "Which color should the button use?",
	options: [
		{ label: "Red (Recommended)", description: "Matches the brand." },
		{ label: "Blue", description: "Matches the links." },
	],
};
const size: QuestionnaireQuestion = {
	id: "size",
	header: "Size",
	question: "How large should it be?",
	options: [
		{ label: "Small", description: "Fits the toolbar." },
		{ label: "Large", description: "Stands out." },
	],
};

describe("tool:user.input_request questionnaire", () => {
	it("accepts one to three questions of two to three options each", () => {
		expect(parseQuestionnaireArguments({ questions: [color, size] })).toEqual({ ok: true, questions: [color, size] });
	});

	it.each([
		["no question", { questions: [] }, "1-3 items; got 0"],
		["four questions", { questions: [color, size, { ...color, id: "c2" }, { ...color, id: "c3" }] }, "1-3 items; got 4"],
		["one option", { questions: [{ ...color, options: [color.options[0]] }] }, "2-3 choices; got 1"],
		["four options", { questions: [{ ...color, options: [...color.options, ...size.options] }] }, "2-3 choices; got 4"],
		["its own Other", { questions: [{ ...color, options: [color.options[0], { label: "Other", description: "Anything." }] }] }, "the page adds \"Other\" itself"],
		["a repeated id", { questions: [color, { ...size, id: "color" }] }, "repeats an earlier question id"],
		["a long header", { questions: [{ ...color, header: "A header that is too long" }] }, "at most 12 characters"],
		["an open question", { prompt: "What should we do next?" }, "Unknown argument(s): prompt"],
	])("rejects %s and says to ask open questions in plain text", (ignoredName, input, detail) => {
		const parsed = parseQuestionnaireArguments(input);
		expect(parsed.ok).toBe(false);
		if (parsed.ok) return;
		expect(parsed.message).toContain(detail);
		expect(parsed.message).toContain("write it to the user in plain text");
	});

	it("reads as Markdown with every option, and an answer reads as one line per question", () => {
		expect(questionnaireMarkdown([color, size])).toBe([
			"**Color** — Which color should the button use?",
			"- Red (Recommended) — Matches the brand.",
			"- Blue — Matches the links.",
			"",
			"**Size** — How large should it be?",
			"- Small — Fits the toolbar.",
			"- Large — Stands out.",
		].join("\n"));
		expect(questionnaireAnswerText([color, size], { answers: { color: { answers: ["Blue"] }, size: { answers: ["Huge, please"] } } }))
			.toBe("Color: Blue\nSize: Huge, please");
		expect(questionnaireAnswerText([color], "Plain text answer")).toBe("Plain text answer");
		expect(questionnaireAnswerText([color, size], { answers: { color: { answers: ["Blue"] } } })).toBe("Color: Blue\nSize: (no answer)");
	});

	it("builds the answer only once each question has a choice, and Other needs text", () => {
		expect(questionnaireAnswerFromChoices([color, size], { color: { kind: "option", label: "Blue" } })).toBeUndefined();
		expect(questionnaireAnswerFromChoices([color, size], { color: { kind: "option", label: "Blue" }, size: { kind: "other", text: "  " } })).toBeUndefined();
		expect(questionnaireAnswerFromChoices([color, size], { color: { kind: "option", label: "Red (Recommended)" }, size: { kind: "other", text: " Huge " } }))
			.toEqual({ answers: { color: { answers: ["Red (Recommended)"] }, size: { answers: ["Huge"] } } });
	});

	it("shows a questionnaire call as Markdown and an InputNode call as its plain prompt", () => {
		expect(inputRequestQuestion({ questions: [color] })).toEqual({ prompt: questionnaireMarkdown([color]), questions: [color] });
		expect(inputRequestQuestion({ prompt: "Fixed question?", answer_label: "Reply" })).toEqual({ prompt: "Fixed question?", answer_label: "Reply" });
	});

	it("rejects an open question from a model with the plain-text advice, while an InputNode's own call keeps its plain prompt", async () => {
		const service = createToolInvocationService({
			registry: createToolRegistry([userInputRequestHandler()]),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const fromModel = await service.execute({
			tool_id: "tool:user.input_request", input: { prompt: "What next?" }, surface: "ai_node_tool_call",
			tool_invocation_id: "ask_open", operation_id: "operation_ask_open", provenance: {},
		});
		expect(fromModel.result).toMatchObject({ ok: false, error: { code: "tool_input_schema_invalid" } });
		expect(fromModel.result.error?.message).toContain("write it to the user in plain text");
		const handler = userInputRequestHandler();
		const context = { surface: "framework" } as Parameters<NonNullable<typeof handler.validate>>[1];
		expect(await handler.validate?.({ prompt: "Fixed question?", answer_label: "Reply" }, context)).toEqual({ prompt: "Fixed question?", answer_label: "Reply" });
		expect(await handler.validate?.({ questions: [color] }, { ...context, surface: "ai_node_tool_call" }))
			.toEqual({ prompt: questionnaireMarkdown([color]), questions: [color] });
	});
});
