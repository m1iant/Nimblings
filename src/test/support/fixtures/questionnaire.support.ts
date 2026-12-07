import { questionnaireMarkdown, type QuestionnaireQuestion } from "../../../core";

/** A one-question questionnaire for scripted `tool:user.input_request` calls; the question text stays searchable. */
export function questionnaireArgs(question: string, header = "Choice"): { questions: QuestionnaireQuestion[] } {
	return {
		questions: [{
			id: "choice",
			header,
			question,
			options: [
				{ label: "Yes (Recommended)", description: "Go ahead as proposed." },
				{ label: "No", description: "Stop and keep things as they are." },
			],
		}],
	};
}

/** The text pages and Introspection show for `questionnaireArgs(question, header)`. */
export function questionnaireText(question: string, header = "Choice"): string {
	return questionnaireMarkdown(questionnaireArgs(question, header).questions);
}
