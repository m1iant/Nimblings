import { useState } from "react";
import type { ConversationItemDTO } from "../../server";
import { type WebTab } from "../navigation/tab";
import { openOperationTab } from "../navigation/openTab";
import { displayStatusText } from "../components/statusText";
import { operationToolDisplayName } from "../operations/operationLabels";
import { teammateAvatarCatalogText } from "../operations/genericToolPresentation";
import { operationIsConversationVisible, operationSupportsDetailed, operationSupportsDropdown } from "../operations/toolDisplayPolicy";
import { consumeToolDropdownValue, ToolDropdownBudget } from "../operations/toolDropdownBudget";
import { conversationToolDetailValue, conversationToolPersistedOmittedChars, conversationToolPersistedOmittedRecords, conversationToolOperation, conversationToolDetailView, conversationToolOperationRef } from "./conversationToolRowData";


type PersistedToolRowProps = {
 sessionId: string;
 sourceItem: ConversationItemDTO;
 resultItem?: ConversationItemDTO;
 openTab?: (tab: WebTab) => void;
};

export function ConversationPersistedToolInvocationRow(props: PersistedToolRowProps) {
 const [expanded, setExpanded] = useState(false);
 return <ConversationPersistedToolInvocationView {...props} expanded={expanded} onExpandedChange={setExpanded} />;
}

/** Controlled persisted fallback; its body mounts only while the native disclosure is open. */
export function ConversationPersistedToolInvocationView(props: PersistedToolRowProps & {
 expanded: boolean;
 onExpandedChange?: (expanded: boolean) => void;
}) {
	const tool = props.sourceItem.tool ?? props.resultItem?.tool;
	if (!tool) return null;
	const outcome = props.resultItem?.tool?.outcome ?? tool.outcome;
	const status = outcome ?? tool.operation_status;
	const empty = outcome === "success" && props.resultItem?.tool?.empty_result === true;
	const failed =
		tool.operation_status === "crashed" ||
		["failure", "denied", "invalid", "cancelled", "interrupted"].includes(
			outcome ?? "",
		);
	const budget = new ToolDropdownBudget();
	const inputValue = conversationToolDetailValue(props.sourceItem);
	const resultValue = props.resultItem
		? conversationToolDetailValue(props.resultItem)
		: undefined;
	const resultFirst = failed && resultValue !== undefined;
	const resultDetail = resultFirst
		? consumeToolDropdownValue(budget, resultValue)
		: undefined;
	const inputDetail = consumeToolDropdownValue(budget, inputValue);
	const budgetedResultDetail =
		resultDetail ?? consumeToolDropdownValue(budget, resultValue);
	const persistedOmittedCharacters =
		conversationToolPersistedOmittedChars(props.sourceItem) +
		(props.resultItem
			? conversationToolPersistedOmittedChars(props.resultItem)
			: 0);
	const persistedOmittedRecords =
		conversationToolPersistedOmittedRecords(props.sourceItem) +
		(props.resultItem
			? conversationToolPersistedOmittedRecords(props.resultItem)
			: 0);
	budget.addPersistedOmission({
		characters: persistedOmittedCharacters,
		records: persistedOmittedRecords,
	});
	const accounting = budget.accounting();
	const budgetOmission = accounting.omission;
	const omittedCharacters = budgetOmission?.characters ?? 0;
	const operation = conversationToolOperation(
		props.sourceItem,
		props.resultItem,
	);
	if (!operationIsConversationVisible(operation)) return null;
	const detailView = conversationToolDetailView(
		props.sourceItem,
		props.resultItem,
	);
	const exactOperationRef = conversationToolOperationRef(tool, props.sessionId);
	const catalogText = teammateAvatarCatalogText(detailView, props.resultItem?.tool?.target?.avatar_catalog ?? tool.target?.avatar_catalog);
	const supportsDropdown = !catalogText && operationSupportsDropdown(operation, detailView);
	const supportsDetailed = operationSupportsDetailed(operation, detailView);
	const title = operationToolDisplayName({ tool_id: tool.tool_id, summary: "" }) ?? tool.tool_id;
	const summary = (
		<>
			<span className="tool-toggle" aria-hidden="true">
				›
			</span>
			<span className="state-chip tool-kind">{title}</span>
			{catalogText ? <span className="tool-main"><span className="tool-primary">{catalogText}</span></span> : null}
			<span className={`tool-result ${empty ? "" : failed ? "fail" : "ok"}`}>
				{empty ? "Empty" : displayStatusText(status)}
			</span>
		</>
	);
	if (!supportsDropdown) {
		return (
			<article
				className="card tool-row transcript-tool-row"
				data-tool-invocation-id={tool.tool_invocation_id}
				data-tool-outcome={outcome}
			>
				<div className="tool-line">{summary}</div>
			</article>
		);
	}
	return (
		<details
			open={props.expanded}
			onToggle={event => props.onExpandedChange?.(event.currentTarget.open)}
			className="card tool-row transcript-tool-row"
			data-tool-invocation-id={tool.tool_invocation_id}
			data-tool-outcome={outcome}
		>
			<summary className="tool-line">{summary}</summary>
			{props.expanded ? <div className="conversation-tool-detail">
				{inputDetail.text ? (
					<section>
						<div className="eyebrow">Input</div>
						<pre className="output-preview">{inputDetail.text}</pre>
					</section>
				) : null}
				{budgetedResultDetail.text ? (
					<section>
						<div className="eyebrow">Result</div>
						<pre className="output-preview">
							{budgetedResultDetail.text}
						</pre>
					</section>
				) : null}
				{budgetOmission ? (
					<p className="muted" data-testid="conversation-tool-omission">
						Additional tool detail omitted
						{budgetOmission?.records
							? ` (${budgetOmission.records} record${budgetOmission.records === 1 ? "" : "s"})`
							: ""}
						{omittedCharacters > 0
							? `; ${omittedCharacters} characters omitted`
							: ""}
						.
					</p>
				) : null}
				{supportsDetailed && props.openTab && exactOperationRef ? (
					<div className="message-actions">
						<button
							type="button"
							className="text-button"
							onClick={() =>
								props.openTab?.(
									openOperationTab(
										exactOperationRef.operation_id,
										tool.tool_id,
									),
								)
							}
						>
							Open details
						</button>
					</div>
				) : null}
			</div> : null}
		</details>
	);
}
