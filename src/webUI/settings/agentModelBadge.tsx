import type { ModelSelectionDTO } from "../../server";
import {
	effortDisplayName,
	modelCompactDisplayName,
	providerShortLabel,
} from "../../core";
import { InlineModelPicker } from "./inlineModelPicker";
import type { ModelSelectionTarget } from "./modelSelectionClient";
import { useModelAlias } from "./useProviderCatalog";
import "./model-controls.css";

export function AgentModelBadge(props: {
	selection?: ModelSelectionDTO;
	compact?: boolean;
	target?: ModelSelectionTarget;
	readOnly?: boolean;
	onEdit?: () => void;
	editLabel?: string;
}) {
	const selection = props.selection;
	if (!selection) return null;
	const target = props.target ?? (selection.control ? { sessionId: selection.control.session_id, conversationId: selection.control.conversation_id } : undefined);
	const content = (current: ModelSelectionDTO) => <ModelBadgeContents selection={current} compact={props.compact} />;
	if (props.onEdit) return <button type="button" className={`agent-model-badge agent-model-trigger${props.compact ? " is-compact" : ""}`} title={props.editLabel ?? "Edit Teammate definition model and reasoning effort"} aria-label={props.editLabel ?? "Edit Teammate definition model and reasoning effort"} onClick={(event) => { event.stopPropagation(); props.onEdit?.(); }}>{content(selection)}</button>;
	if (!props.readOnly && target && (props.target || selection.control?.editable)) return <InlineModelPicker key={`${target.sessionId}:${target.conversationId}`} selection={selection} target={target} compact={props.compact} renderSelection={content} />;
	const title = props.readOnly
		? "Current conversation configuration. This historical view is read-only; previous calls keep their original model."
		: selection.control?.unavailable_reason ?? (selection.status === "unavailable"
			? (selection.unavailable_reason ?? "Current model configuration is unavailable")
			: `Current configuration · ${selection.provider_id} / ${selection.model_id}. Applies to future calls; previous calls keep their original model.`);
	return <span className={`agent-model-badge${props.compact ? " is-compact" : ""}`} title={title} aria-description={title}>{content(selection)}</span>;
}

function ModelBadgeContents(props: { selection: ModelSelectionDTO; compact?: boolean }) {
	const selection = props.selection;
	const aliasName = useModelAlias(selection.provider_id, selection.model_id);
	const provider = selection.provider_id ? providerShortLabel(selection.provider_id) : null;
	const model = selection.model_id
		? modelCompactDisplayName(selection.model_id, aliasName)
		: "Model unavailable";
	const isDefaultEffort =
		selection.effort_source !== "unavailable" &&
		!selection.reasoning_effort &&
		Boolean(selection.default_reasoning_effort);
	const effort =
		selection.effort_source === "unavailable"
			? "Effort unavailable"
			: selection.reasoning_effort
				? effortDisplayName(selection.reasoning_effort)
				: selection.supported_reasoning_efforts?.length === 0
					? (props.compact ? null : "No reasoning")
					: selection.default_reasoning_effort
						? effortDisplayName(selection.default_reasoning_effort)
						: "Provider default";
	const effortTitle = isDefaultEffort && selection.default_reasoning_effort
		? `Default (${effortDisplayName(selection.default_reasoning_effort)})`
		: effort ?? undefined;
	return (
		<>
			{provider ? (
				<span className="agent-model-provider" title={selection.provider_id ?? undefined}>
					{provider}
				</span>
			) : null}
			<span className="agent-model-name" title={selection.model_id ?? undefined}>{model}</span>
			{effort ? (
				<span
					className={`agent-model-effort${isDefaultEffort ? " is-default" : ""}`}
					title={effortTitle}
				>
					{effort}
				</span>
			) : null}
		</>
	);
}
