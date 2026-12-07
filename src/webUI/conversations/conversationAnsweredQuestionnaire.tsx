import type { ConversationAnsweredQuestionnaireDTO } from "../../server";
import "./conversation-answered-questionnaire.css";

/**
 * An answered tool:user.input_request questionnaire: each question with every option it
 * offered, the chosen ones marked "Your answer", and text written under Other listed after
 * them. A reply typed for the whole questionnaire marks nothing; the answer below says it.
 */
export function AnsweredQuestionnaire(props: { questionnaire: ConversationAnsweredQuestionnaireDTO }) {
	return (
		<div className="answered-questionnaire" data-answer-form={props.questionnaire.answer_form}>
			{props.questionnaire.questions.map((question) => (
				<section key={question.id} className="answered-questionnaire-question" aria-label={question.header}>
					<p className="answered-questionnaire-prompt"><strong>{question.header}</strong> {question.question}</p>
					<ul className="answered-questionnaire-options">
						{question.options.map((option, index) => (
							<li key={`${index}:${option.label}`} className="answered-questionnaire-option" data-chosen={option.chosen ? "true" : "false"}>
								<span className="answered-questionnaire-label">{option.label}</span>
								{option.chosen ? <span className="answered-questionnaire-pick">Your answer</span> : null}
								<div className="answered-questionnaire-description">{option.description}</div>
							</li>
						))}
						{question.other_answers.map((text, index) => (
							<li key={`other:${index}`} className="answered-questionnaire-option answered-questionnaire-other" data-chosen="true">
								<span className="answered-questionnaire-label">Other</span>
								<span className="answered-questionnaire-pick">Your answer</span>
								<div className="answered-questionnaire-text">{text}</div>
							</li>
						))}
						{question.ambiguous_answers.map((text, index) => (
							<li key={`ambiguous:${index}`} className="answered-questionnaire-option answered-questionnaire-ambiguous" data-chosen="unresolved">
								<span className="answered-questionnaire-label">{text}</span>
								<span className="answered-questionnaire-pick">Your answer · more than one option has this label</span>
							</li>
						))}
					</ul>
				</section>
			))}
		</div>
	);
}
