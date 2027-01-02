import { Send } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import type { ConversationPendingInputRequestDTO, FlowRunInputPresentationDTO } from "../../server";
import {
	parseInputRequestAnswerDraft,
	questionnaireAnswerFromChoices,
	type QuestionnaireChoice,
	type QuestionnaireQuestion,
} from "../../core";
import { createClientCommandId } from "../data/commandClient";
import { InputActionFeedback, useConversationInputAction } from "../conversations/input/conversationInputAction";
import { inputStateKey } from "../conversations/input/conversationInputProvider";
import {
	useSessionJsonDraft,
	useSessionTextDraft,
} from "../conversations/input/draftStorage";
import { MessageContent } from "../components/messageMarkdown";
import { prepareInputRequestAnswer } from "../conversations/input/conversationInputTransport";
import { type WebTab } from "../navigation/tab";
import { openCommandResultTarget } from "../data/commandResultTarget";

export function flowRunInputAsAnswerRequest(input: FlowRunInputPresentationDTO): ConversationPendingInputRequestDTO {
	if (input.status !== "pending") throw new Error("Only pending questions accept an answer.");
	return {
		input_request_id: input.input_request_id,
		source_kind: "node",
		asked_by: input.asked_by,
		status: "pending",
		has_prompt: true,
		prompt_preview: { text: input.question, truncated: false, omitted_chars: 0, max_chars: input.question.length },
		answer_label: input.answer_label,
		has_answer: false,
		created_at: input.created_at,
	};
}

export function InputRequestAnswerForm(props: {
	sessionId: string;
	input: ConversationPendingInputRequestDTO;
	openTab?: (tab: WebTab) => void;
	/** The Conversation this form is shown in; on the asking node's own page the card skips "Open conversation". */
	conversationId?: string;
	presentation?: "default" | "conversation" | "graph-run";
	onOptimisticSubmit?: (text: string) => string;
	onOptimisticFailure?: (messageId: string) => void;
}) {
	const scope = inputStateKey(props.sessionId, "input-answer", props.input.input_request_id);
	const answerState = useSessionTextDraft(scope);
	const action = useConversationInputAction(scope);
	const mounted = useRef(false);
	const currentScope = useRef(scope);
	currentScope.current = scope;
	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);
	const disabled = props.input.status !== "pending";
	const ownPage = Boolean(props.conversationId && props.input.asked_by?.conversation_id === props.conversationId);
	const promptText = props.input.prompt_preview?.text;
	if (props.input.questions?.length) return <QuestionnaireAnswerForm {...props} questions={props.input.questions} ownPage={ownPage} />;
	const submit = () => {
		if (disabled || action.locked) return;
		const submitted = answerState.cell.get();
		let optimisticMessageId: string | undefined;
		action.run(() => {
			const admission = parseInputRequestAnswerDraft("text", submitted.value);
			if (!admission.ok) throw new Error(admission.message);
			const command = prepareInputRequestAnswer({
				sessionId: props.sessionId, clientCommandId: createClientCommandId(), requestedBy: { actor_id: "actor_captain" },
			}, { inputRequestId: props.input.input_request_id, answer: admission.answer });
			optimisticMessageId = props.onOptimisticSubmit?.(submitted.value);
			return command;
		}, (result) => {
			answerState.cell.clearIfRevision(submitted.revision, "");
			if (mounted.current && currentScope.current === scope && props.presentation !== "conversation" && props.presentation !== "graph-run" && props.openTab) {
				openCommandResultTarget(result, props.openTab);
			}
		}, () => {
			if (optimisticMessageId) {
				props.onOptimisticFailure?.(optimisticMessageId);
				optimisticMessageId = undefined;
			}
		});
	};
	return (
		<form
			className={`inline-command-form${
				props.presentation === "conversation" ? " conversation-input-form" : props.presentation === "graph-run" ? " graph-run-input-form" : ""
			}`}
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<div>
				{props.input.asked_by ? (
					<InputRequestAsker asker={props.input.asked_by} openTab={props.openTab} ownPage={ownPage} />
				) : props.presentation === "graph-run" ? null : <div className="eyebrow">Input needed</div>}
				{promptText ? <MessageContent text={promptText} /> : <p>Input is required to continue.</p>}
				<p className="muted input-request-hint" data-testid="input-request-hint">
					{replyHint(props.input.asked_by, ownPage)}
					{props.input.asked_by ? " You can answer while the Session is paused. Use Continue Session to resume after answering." : null}
				</p>
			</div>
			<textarea
				value={answerState.value}
				onChange={(event) => answerState.set(event.target.value)}
				aria-label={props.input.answer_label ?? "Answer"}
				placeholder={props.input.answer_label ?? "Answer"}
				disabled={disabled || action.locked}
			/>
			<button
				type="submit"
				className="text-button"
				disabled={disabled || action.locked}
			>
				<Send size={14} /> Answer
			</button>
			{props.input.answer_label_truncated ? (
				<span className="muted" data-testid="input-answer-label-omission">
					Answer label shortened;{props.input.answer_label_omitted_chars ?? 0}{" "}
					characters omitted.
				</span>
			) : null}
			<InputActionFeedback action={action} />
		</form>
	);
}

export const QUESTIONNAIRE_SKIP_ANSWER = "User skipped this questionnaire. Proceed with your recommended defaults or best judgment.";

/**
 * A multiple-choice questionnaire: one answer per question, from its options or
 * the free-form "Other". The answer goes back in Codex's shape,
 * `{"answers": {"<id>": {"answers": ["<label or text>"]}}}`.
 */
type QuestionnaireChoicesMap = Record<string, QuestionnaireChoice | undefined>;

function parseQuestionnaireChoicesDraft(raw: unknown): QuestionnaireChoicesMap | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const parsed: QuestionnaireChoicesMap = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue;
		const entry = value as Record<string, unknown>;
		if (entry.kind === "option" && typeof entry.label === "string") {
			parsed[key] = { kind: "option", label: entry.label };
		} else if (entry.kind === "other" && typeof entry.text === "string") {
			parsed[key] = { kind: "other", text: entry.text };
		}
	}
	return parsed;
}

function emptyQuestionnaireChoices(): QuestionnaireChoicesMap {
	return {};
}

function isQuestionnaireChoicesEmpty(value: QuestionnaireChoicesMap): boolean {
	return Object.keys(value).length === 0;
}

function QuestionnaireAnswerForm(props: Parameters<typeof InputRequestAnswerForm>[0] & {
	questions: readonly QuestionnaireQuestion[];
	ownPage: boolean;
}) {
	const scope = inputStateKey(props.sessionId, "input-answer", props.input.input_request_id);
	const choicesScope = inputStateKey(props.sessionId, "questionnaire-choices", props.input.input_request_id);
	const action = useConversationInputAction(scope);
	const choicesState = useSessionJsonDraft<QuestionnaireChoicesMap>(
		choicesScope,
		parseQuestionnaireChoicesDraft,
		emptyQuestionnaireChoices,
		isQuestionnaireChoicesEmpty,
	);
	const choices = choicesState.value;
	const setChoices = useCallback(
		(update: QuestionnaireChoicesMap | ((current: QuestionnaireChoicesMap) => QuestionnaireChoicesMap)) => {
			choicesState.set(update);
		},
		[choicesState],
	);
	const disabled = props.input.status !== "pending" || action.locked;
	const answer = questionnaireAnswerFromChoices(props.questions, choices);
	const complete = answer !== undefined;
	const submit = (response: typeof answer | string = answer) => {
		if (disabled || !response) return;
		const submitted = choicesState.cell.get();
		action.run(() => prepareInputRequestAnswer({
			sessionId: props.sessionId, clientCommandId: createClientCommandId(), requestedBy: { actor_id: "actor_captain" },
		}, { inputRequestId: props.input.input_request_id, answer: response }), () => {
			choicesState.cell.clearIfRevision(submitted.revision, {});
		});
	};
	return (
		<form
			className={`inline-command-form questionnaire-form${props.presentation === "conversation" ? " conversation-input-form" : props.presentation === "graph-run" ? " graph-run-input-form" : ""}`}
			onSubmit={(event) => { event.preventDefault(); submit(); }}
		>
			<div>
				{props.input.asked_by ? (
					<InputRequestAsker asker={props.input.asked_by} openTab={props.openTab} ownPage={props.ownPage} />
				) : <div className="eyebrow">Input needed</div>}
				<p className="muted input-request-hint" data-testid="input-request-hint">
					{props.input.message_answers
						? "Pick an answer for each question, or choose Other and write your own. A message sent from the box below answers this questionnaire in your own words."
						: <>Pick an answer for each question, or choose Other and write your own. A message sent from the box below skips this questionnaire and goes straight to {props.input.asked_by && !props.ownPage ? props.input.asked_by.node_label : "this agent"}.</>}
					{props.input.asked_by ? " Click Answer to save your choices. If the Session is paused, use Continue Session to resume." : null}
				</p>
			</div>
			{props.questions.map((question) => {
				const choice = choices[question.id];
				const name = `${props.input.input_request_id}:${question.id}`;
				const choose = (next: QuestionnaireChoice) => setChoices((current) => ({ ...current, [question.id]: next }));
				return (
					<fieldset key={question.id} className="questionnaire-question" disabled={disabled}>
						<legend><strong>{question.header}</strong> {question.question}</legend>
						{question.options.map((option) => (
							<label key={option.label} className="questionnaire-option">
								<input type="radio" name={name} checked={choice?.kind === "option" && choice.label === option.label}
									onChange={() => choose({ kind: "option", label: option.label })} />
								<span><span className="questionnaire-option-label">{option.label}</span> <span className="muted">{option.description}</span></span>
							</label>
						))}
						<label className="questionnaire-option">
							<input type="radio" name={name} checked={choice?.kind === "other"}
								onChange={() => choose({ kind: "other", text: choice?.kind === "other" ? choice.text : "" })} />
							<span className="questionnaire-option-label">Other</span>
						</label>
						{choice?.kind === "other" ? (
							<textarea aria-label={`${question.header}: your answer`} placeholder="Your answer" value={choice.text}
								onChange={(event) => choose({ kind: "other", text: event.target.value })} />
						) : null}
					</fieldset>
				);
			})}
			<div className="questionnaire-actions">
				<button type="submit" className="text-button" disabled={disabled || !complete}>
					<Send size={14} /> Answer
				</button>
				<button type="button" className="text-button" data-testid="questionnaire-skip-button"
					disabled={disabled} onClick={() => submit(QUESTIONNAIRE_SKIP_ANSWER)}>Skip</button>
			</div>
			<InputActionFeedback action={action} />
		</form>
	);
}

/**
 * Where the reply goes, so the person knows whether a question typed here reaches anyone.
 * An AINode's question returns the reply as its tool result and the model reads it, so the
 * person can ask back first; an InputNode has no model behind it and passes the text on as written.
 */
function replyHint(asker: ConversationPendingInputRequestDTO["asked_by"], ownPage: boolean): string {
	if (asker?.kind === "input_node") {
		return "Plain-text answer. It becomes this node's result and is passed on as written; nobody reads a question typed here.";
	}
	const reader = asker && !ownPage ? asker.node_label : "this agent";
	return `Your reply goes back to ${reader} as the answer. You can ask a question first; it can explain and ask again.`;
}

/**
 * Names the node that is waiting. Parallel branches can wait at the same time;
 * each question names its own node. An AINode asked in its Conversation, where
 * the person can also ask back before deciding; on that page itself the card
 * says only "Input needed" and offers no link to the page already open.
 */
function InputRequestAsker(props: { asker: NonNullable<ConversationPendingInputRequestDTO["asked_by"]>; openTab?: (tab: WebTab) => void; ownPage?: boolean }) {
	const { asker } = props;
	const canOpen = !props.ownPage && asker.kind === "ai_node" && Boolean(asker.graph_id && asker.graph_version_id);
	return (
		<div className="eyebrow input-request-asker" data-graph-node-id={asker.graph_node_id} data-asked-by={asker.kind} data-own-page={props.ownPage ? "true" : undefined}>
			<span>{props.ownPage ? "Input needed" : asker.kind === "ai_node" ? `${asker.node_label} asks` : `Input needed · ${asker.node_label}`}</span>
			{canOpen && props.openTab ? (
				<button
					type="button"
					className="text-button"
					onClick={() => props.openTab?.({
						id: `ai-node:${asker.graph_id}:${asker.graph_node_id}`, kind: "ai-node", title: asker.node_label,
						graphId: asker.graph_id, graphNodeId: asker.graph_node_id, graphVersionId: asker.graph_version_id,
						flowRunId: asker.flow_run_id, nodeRunId: asker.node_run_id,
					})}
				>
					Open conversation
				</button>
			) : null}
		</div>
	);
}
