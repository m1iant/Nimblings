import { isJsonObject, type JsonValue } from "../util/jsonValue";

/**
 * The questionnaire of `tool:user.input_request`, shaped like Codex's
 * `request_user_input`: one to three short multiple-choice questions. The page
 * adds a free-form "Other" choice to every question, so options never carry one.
 */
export type QuestionnaireOption = { label: string; description: string };
export type QuestionnaireQuestion = {
	id: string;
	header: string;
	question: string;
	options: QuestionnaireOption[];
};
/** Codex's answer shape: each question id maps to the chosen labels or the person's own text. */
export type QuestionnaireAnswer = { answers: Record<string, { answers: string[] }> };

export const QUESTIONNAIRE_LIMITS = {
	minQuestions: 1,
	maxQuestions: 3,
	minOptions: 2,
	maxOptions: 3,
	maxHeaderChars: 12,
} as const;

/** Sent back when a model asks an open question through the questionnaire. */
export const QUESTIONNAIRE_OPEN_QUESTION_MESSAGE =
	"tool:user.input_request is a multiple-choice questionnaire: pass questions (1-3), each with id, header, question and 2-3 options of {label, description}. To ask an open question, write it to the user in plain text and end your reply without calling a completion tool; their answer comes back to you here.";

export function parseQuestionnaireArguments(
	input: JsonValue,
): { ok: true; questions: QuestionnaireQuestion[] } | { ok: false; message: string } {
	const fail = (detail: string) => ({ ok: false as const, message: `${detail} ${QUESTIONNAIRE_OPEN_QUESTION_MESSAGE}` });
	if (!isJsonObject(input)) return fail("Arguments must be an object.");
	const extra = Object.keys(input).filter((key) => key !== "questions");
	if (extra.length > 0) return fail(`Unknown argument(s): ${extra.join(", ")}.`);
	const raw = input.questions;
	if (!Array.isArray(raw)) return fail("questions is required.");
	if (raw.length < QUESTIONNAIRE_LIMITS.minQuestions || raw.length > QUESTIONNAIRE_LIMITS.maxQuestions)
		return fail(`questions must hold ${QUESTIONNAIRE_LIMITS.minQuestions}-${QUESTIONNAIRE_LIMITS.maxQuestions} items; got ${raw.length}.`);
	const questions: QuestionnaireQuestion[] = [];
	const ids = new Set<string>();
	for (const [index, item] of raw.entries()) {
		const at = `questions[${index}]`;
		if (!isJsonObject(item)) return fail(`${at} must be an object.`);
		const unknown = Object.keys(item).filter((key) => !["id", "header", "question", "options"].includes(key));
		if (unknown.length > 0) return fail(`${at} has unknown field(s): ${unknown.join(", ")}.`);
		const id = text(item.id);
		const header = text(item.header);
		const question = text(item.question);
		if (!id) return fail(`${at}.id must be a non-empty string.`);
		if (ids.has(id)) return fail(`${at}.id "${id}" repeats an earlier question id.`);
		ids.add(id);
		if (!header) return fail(`${at}.header must be a non-empty string.`);
		if ([...header].length > QUESTIONNAIRE_LIMITS.maxHeaderChars)
			return fail(`${at}.header must be at most ${QUESTIONNAIRE_LIMITS.maxHeaderChars} characters; got "${header}".`);
		if (!question) return fail(`${at}.question must be a non-empty string.`);
		if (!Array.isArray(item.options)) return fail(`${at}.options is required.`);
		if (item.options.length < QUESTIONNAIRE_LIMITS.minOptions || item.options.length > QUESTIONNAIRE_LIMITS.maxOptions)
			return fail(`${at}.options must hold ${QUESTIONNAIRE_LIMITS.minOptions}-${QUESTIONNAIRE_LIMITS.maxOptions} choices; got ${item.options.length}.`);
		const options: QuestionnaireOption[] = [];
		for (const [optionIndex, option] of item.options.entries()) {
			const optionAt = `${at}.options[${optionIndex}]`;
			if (!isJsonObject(option)) return fail(`${optionAt} must be an object.`);
			const label = text(option.label);
			const description = text(option.description);
			if (!label || !description) return fail(`${optionAt} needs a non-empty label and description.`);
			if (/^other\b/i.test(label)) return fail(`${optionAt} is "${label}"; the page adds "Other" itself, so leave it out.`);
			options.push({ label, description });
		}
		questions.push({ id, header, question, options });
	}
	return { ok: true, questions };
}

/** The questionnaire as Markdown, for the transcript, the question list and Introspection. */
export function questionnaireMarkdown(questions: readonly QuestionnaireQuestion[]): string {
	return questions
		.map((question) => [
			`**${question.header}** — ${question.question}`,
			...question.options.map((option) => `- ${option.label} — ${option.description}`),
		].join("\n"))
		.join("\n\n");
}

/** The person's answer as readable text: one line per question, or their plain text as written. */
export function questionnaireAnswerText(
	questions: readonly QuestionnaireQuestion[],
	answer: JsonValue,
): string {
	if (typeof answer === "string") return answer;
	if (!isJsonObject(answer) || !isJsonObject(answer.answers)) return JSON.stringify(answer);
	const answers = answer.answers;
	const lines = questions.map((question) => {
		const entry = answers[question.id];
		const chosen = isJsonObject(entry) && Array.isArray(entry.answers)
			? entry.answers.filter((value): value is string => typeof value === "string")
			: [];
		return `${question.header}: ${chosen.length > 0 ? chosen.join("; ") : "(no answer)"}`;
	});
	return lines.join("\n");
}

/** The questions of a `tool:user.input_request` call, or undefined for the plain-question form InputNodes use. */
export function questionnaireFromArguments(input: JsonValue | undefined): QuestionnaireQuestion[] | undefined {
	if (input === undefined) return undefined;
	const parsed = parseQuestionnaireArguments(input);
	return parsed.ok ? parsed.questions : undefined;
}

function text(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * What a `tool:user.input_request` call asks, from its arguments: a questionnaire
 * as Markdown with its questions, or the plain prompt of an InputNode's fixed question.
 */
export function inputRequestQuestion(input: JsonValue | undefined): {
	prompt?: string;
	answer_label?: string;
	questions?: QuestionnaireQuestion[];
} {
	if (!isJsonObject(input)) return {};
	const questions = Array.isArray(input.questions) ? questionnaireFromArguments(input) : undefined;
	if (questions) return { prompt: questionnaireMarkdown(questions), questions };
	const answerLabel = typeof input.answer_label === "string" ? input.answer_label : undefined;
	return {
		...(typeof input.prompt === "string" ? { prompt: input.prompt } : {}),
		...(answerLabel !== undefined ? { answer_label: answerLabel } : {}),
	};
}

/** One question's pick on the card: an offered option, or the person's own text under "Other". */
export type QuestionnaireChoice = { kind: "option"; label: string } | { kind: "other"; text: string };

/** The answer to send once every question has a choice (an "Other" needs text); undefined before that. */
export function questionnaireAnswerFromChoices(
	questions: readonly QuestionnaireQuestion[],
	choices: Readonly<Record<string, QuestionnaireChoice | undefined>>,
): QuestionnaireAnswer | undefined {
	const answers: QuestionnaireAnswer["answers"] = {};
	for (const question of questions) {
		const choice = choices[question.id];
		const value = choice?.kind === "option" ? choice.label : choice?.text.trim();
		if (!value) return undefined;
		answers[question.id] = { answers: [value] };
	}
	return { answers };
}
