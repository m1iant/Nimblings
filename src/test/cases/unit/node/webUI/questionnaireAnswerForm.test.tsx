import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationPendingInputRequestDTO } from "../../../../../server";
import { InputStoreContext, inputStateKey } from "../../../../../webUI/conversations/input/conversationInputProvider";
import { ConversationInputStore } from "../../../../../webUI/conversations/input/conversationInputStore";
import { QUESTIONNAIRE_SKIP_ANSWER, flowRunInputAsAnswerRequest, InputRequestAnswerForm } from "../../../../../webUI/flowRuns/flowRunInput";

const questionnaire: ConversationPendingInputRequestDTO = {
	input_request_id: "input_questionnaire",
	source_kind: "conversation",
	asked_by: {
		kind: "ai_node", graph_node_id: "plan", node_label: "Deploy planner", node_run_id: "node_plan",
		flow_run_id: "flow_plan", graph_id: "graph_plan", graph_version_id: "version_plan", conversation_id: "conversation_reviewer",
	},
	status: "pending",
	has_prompt: true,
	prompt_preview: { text: "**Target** — Where should it deploy?", truncated: false, omitted_chars: 0, max_chars: 40 },
	questions: [{
		id: "target",
		header: "Target",
		question: "Where should it deploy?",
		options: [
			{ label: "Staging (Recommended)", description: "Safe to try first." },
			{ label: "Production", description: "Users see it at once." },
		],
	}],
	has_answer: false,
	created_at: "2026-10-19T08:00:00.000Z",
};

const render = (input: ConversationPendingInputRequestDTO, conversationId?: string, presentation: "conversation" | "graph-run" = "conversation") => renderToStaticMarkup(
	createElement(QueryClientProvider, { client: new QueryClient() },
		createElement(InputRequestAnswerForm, { sessionId: "session_questionnaire", input, openTab: () => undefined, presentation, conversationId })),
);

describe("Questionnaire answer card", () => {
	it("offers each option and Other, explains that a message instead skips it, and waits for a choice", () => {
		const html = render(questionnaire, "conversation_reviewer");
		expect(html).toContain("questionnaire-form");
		expect(html).toContain("<legend><strong>Target</strong> Where should it deploy?</legend>");
		expect(html).toContain("Staging (Recommended)");
		expect(html).toContain("Safe to try first.");
		expect(html).toContain("Production");
		expect(html.match(/type="radio"/g)).toHaveLength(3);
		expect(html).toContain(">Other<");
		expect(html).toContain("A message sent from the box below skips this questionnaire and goes straight to this agent.");
		// No free-text box until Other is chosen, and nothing to send yet.
		expect(html).not.toContain("<textarea");
		expect(html).toMatch(/<button type="submit"[^>]*disabled=""/u);
	});

	it("names the asking node when shown on another page, and keeps the plain answer box for a plain question", () => {
		expect(render(questionnaire)).toContain("goes straight to Deploy planner.");
		const plain = render({ ...questionnaire, questions: undefined, prompt_preview: { text: "Fixed question?", truncated: false, omitted_chars: 0, max_chars: 20 }, answer_label: "Reply" });
		expect(plain).not.toContain("questionnaire-form");
		expect(plain).toContain('aria-label="Reply"');
	});

	it("says that a message from the box answers Captain's own questionnaire", () => {
		const html = render({ ...questionnaire, asked_by: undefined, message_answers: true }, "conversation_captain");
		expect(html).toContain("A message sent from the box below answers this questionnaire in your own words.");
		expect(html).not.toContain("skips this questionnaire");
		expect(html).not.toContain("click Continue first");
	});

	it.each(["conversation", "graph-run"] as const)("distinguishes Answer from Continue Session in the %s presentation", (presentation) => {
		const hint = "Click Answer to save your choices. If the Session is paused, use Continue Session to resume.";
		expect(render(questionnaire, "conversation_reviewer", presentation)).toContain(hint);
		expect(render(questionnaire, "conversation_reviewer", presentation)).not.toContain("click Continue first");
		// The Flow page and the inline FlowRun row adapt their question to the same answer card.
		const flowQuestion = flowRunInputAsAnswerRequest({
			input_request_id: questionnaire.input_request_id, node_run_id: "node_plan", graph_node_id: "plan",
			asked_by: questionnaire.asked_by!, status: "pending", question: "Where should it deploy?", created_at: questionnaire.created_at,
		});
		expect(render(flowQuestion, undefined, presentation)).toContain("You can answer while the Session is paused. Use Continue Session to resume after answering.");
		expect(render({ ...flowQuestion, asked_by: undefined }, undefined, presentation)).not.toContain(hint);
	});
});

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])("submits Skip with a partial draft present: %s", async partial => {
	const sessionId = "session_questionnaire";
	const store = new ConversationInputStore();
	const scope = inputStateKey(sessionId, "questionnaire-choices", questionnaire.input_request_id);
	const initial = partial ? { target: { kind: "option", label: "Production" } } : {};
	const question = questionnaire.questions![0];
	const input = { ...questionnaire, questions: [question, { ...question, id: "secondary" }] };
	const choices = store.cell(scope, () => initial);
	const fetcher = vi.fn(async (_path: string, init: RequestInit) => Response.json({
		status: "completed", command_id: JSON.parse(String(init.body)).client_command_id, command_type: "input.answer",
		read_model_hint: { kind: "session_timeline", session_id: sessionId },
	}));
	vi.stubGlobal("fetch", fetcher);
	let skip!: () => void;
	function Capture() {
		const card = InputRequestAnswerForm({ sessionId, input });
		const form = card.type(card.props);
		const row = form.props.children.find((child: React.ReactElement<Record<string, unknown>>) => child?.props?.className === "questionnaire-actions");
		const button = row.props.children.find((child: React.ReactElement<Record<string, unknown>>) => child.props["data-testid"] === "questionnaire-skip-button");
		expect(button.props.disabled).toBe(false);
		skip = button.props.onClick;
		return form;
	}
	const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
		<InputStoreContext.Provider value={store}><Capture /></InputStoreContext.Provider>
	</QueryClientProvider>);
	expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
	skip();
	expect(choices.get().value).toEqual(initial);
	await vi.waitFor(() => expect(choices.get()).toEqual({ revision: 1, value: {} }));
	const [path, init] = fetcher.mock.calls[0];
	expect(path).toBe("/sessions/session_questionnaire/input-requests/input_questionnaire/answer");
	expect(init.method).toBe("POST");
	expect(JSON.parse(String(init.body)).payload.answer).toBe(QUESTIONNAIRE_SKIP_ANSWER);
});
