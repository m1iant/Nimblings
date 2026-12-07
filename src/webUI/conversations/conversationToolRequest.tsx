// biome-ignore-all lint/suspicious/noArrayIndexKey: Requested replacement slots are immutable within a stored tool call.
import type { ConversationItemDTO } from "../../server";
import type { JsonValue } from "../../core";
import { operationToolDisplayName } from "../operations/operationLabels";
import { readableToolValue } from "../components/readableToolValue";
import { SourceCodeViewer } from "../components/sourceCodeViewer";
import { sourceLanguageFromPath } from "../components/sourceLanguage";

/** Shows requested input only. An unlinked call has no execution or resulting diff. */
export function ConversationUnlinkedToolCall(props: { item: ConversationItemDTO }) {
	const request = props.item.tool_request;
	const input = record(request?.input);
	const visibleInput = request?.tool_id.startsWith("tool:file.") ? request.input
		: (request?.tool_id === "tool:agent.spawn" || request?.tool_id === "tool:image.generate") && typeof input?.prompt === "string"
			? { prompt: input.prompt } : undefined;
	const path = typeof input?.path === "string" ? input.path : undefined;
	const label = operationToolDisplayName({ tool_id: request?.tool_id, summary: "" }) ?? "Tool";
	const replacements = request?.tool_id === "tool:file.update" && Array.isArray(input?.replacements)
		? input.replacements : undefined;
	const hasInput = visibleInput !== undefined;
	const line = <>
		<span className="tool-toggle" aria-hidden="true">{hasInput ? "›" : ""}</span>
		<span className="state-chip tool-kind">{label}</span>
		<span className="tool-main">
			<span className="tool-primary">{path ?? "Tool request"}</span>
		</span>
		<span className="tool-result">Requested</span>
	</>;
	const content = hasInput ? <div className="conversation-tool-detail">
		{replacements ? replacements.map((replacement, index) => {
			const entry = record(replacement);
			if (!entry) return <p key={index}>{readableToolValue(replacement)}</p>;
			return <section key={index}>
				<h4>Requested replacement {index + 1}{entry.replace_all === true ? " · All occurrences" : ""}</h4>
				{typeof entry.old_text === "string" ? <>
					<div className="eyebrow">Find</div>
					<SourceCodeViewer code={entry.old_text} language={sourceLanguageFromPath(path)} />
				</> : null}
				{typeof entry.new_text === "string" ? <>
					<div className="eyebrow">Replace with</div>
					<SourceCodeViewer code={entry.new_text} language={sourceLanguageFromPath(path)} />
				</> : null}
			</section>;
		}) : <pre className="output-preview">{readableToolValue(visibleInput as JsonValue)}</pre>}
		{request?.omitted ? <p className="muted">Requested input preview shortened
			{request.omitted_chars ? ` · ${request.omitted_chars} characters omitted` : ""}
			{request.omitted_records ? ` · ${request.omitted_records} records omitted` : ""}.</p> : null}
	</div> : null;
	return <article className="card tool-row transcript-tool-row" data-item-id={props.item.item_id} data-item-kind="tool_call">
		{hasInput ? <details><summary className="tool-line">{line}</summary>{content}</details>
			: <div className="tool-line">{line}</div>}
	</article>;
}

function record(value: unknown): Record<string, JsonValue> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, JsonValue> : undefined;
}
