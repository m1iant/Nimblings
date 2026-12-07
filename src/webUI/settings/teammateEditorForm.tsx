import { TeammateIconPicker } from "./teammateIconPicker";
import { Save } from "lucide-react";
import { type ReactNode, useEffect, useId } from "react";
import type { ModelSelectionDTO } from "../../server";
import { effortDisplayName, modelDisplayName, MODEL_PRESETS } from "../../core";
import { MODEL_REASONING_EFFORTS } from "../../core";
import { AgentModelBadge } from "./agentModelBadge";
import { ModelSelector } from "./modelSelector";
import { ABILITY_SECTIONS, type TeammateEditorDraft } from "./teammateDraft";

export function TeammateEditorForm(props: {
	modelFocusRequest?: object;
	defaultModelSelection?: ModelSelectionDTO;
	title: string;
	draft: TeammateEditorDraft;
	setDraft: (draft: TeammateEditorDraft) => void;
	error: string | null;
	submitLabel: string;
	submitting: boolean;
	onSubmit: () => void | Promise<void>;
	fieldsLocked?: boolean;
	modelSelection?: ModelSelectionDTO;
	extraActions?: ReactNode;
}) {
	const modelId = useId();
	const focusModel = () => {
		const field = document.getElementById(modelId);
		field?.scrollIntoView({ block: "nearest" });
		field?.focus();
	};
	useEffect(() => {
		if (!props.modelFocusRequest) return;
		const field = document.getElementById(modelId);
		field?.scrollIntoView({ block: "nearest" });
		field?.focus();
	}, [props.modelFocusRequest, modelId]);
	const update = (patch: Partial<TeammateEditorDraft>) =>
		props.setDraft({ ...props.draft, ...patch });
	const fieldsLocked = props.submitting || props.fieldsLocked;
	return (
		<form
			className="teammate-editor"
			onSubmit={(event) => {
				event.preventDefault();
				void props.onSubmit();
			}}
		>
			<header className="teammate-editor-header">
				<div>
					<div className="eyebrow">Definition editor</div>
					<div className="agent-heading">
						<h3>{props.title}</h3>
						<AgentModelBadge selection={props.modelSelection} onEdit={focusModel} />
					</div>
				</div>
			</header>
			<label>
				<span>Name</span>
				<input
					value={props.draft.name}
					disabled={fieldsLocked}
					onChange={(event) => update({ name: event.target.value })}
					placeholder="Developer"
				/>
				<span className="muted">A unique role name in this project.</span>
			</label>
			<TeammateIconPicker value={props.draft.icon} disabled={fieldsLocked}
				onChange={icon => update({ icon })} />
			<label>
				<span>Description</span>
				<textarea
					value={props.draft.description}
					disabled={fieldsLocked}
					onChange={(event) => update({ description: event.target.value })}
					rows={3}
					placeholder="Short capability summary"
				/>
				<span className="muted">A short summary of what this Teammate does.</span>
			</label>
			<label>
				<span>Prompt</span>
				<textarea
					value={props.draft.prompt}
					disabled={fieldsLocked}
					onChange={(event) => update({ prompt: event.target.value })}
					rows={8}
					placeholder="Persona and operating instructions"
				/>
				<span className="muted">Instructions used by this Teammate when performing tasks.</span>
			</label>
			<div className="teammate-editor-row">
				<div className="teammate-model-field">
					<label htmlFor={modelId}>Model</label>
					<ModelSelector
						id={modelId}
						label="Teammate model"
						value={props.draft.model}
						options={MODEL_PRESETS}
						emptyValue="inherit"
						emptyLabel={`Inherit (${props.defaultModelSelection?.model_id ? modelDisplayName(props.defaultModelSelection.model_id) : "Unavailable"})`}
						disabled={fieldsLocked}
						onChange={(model) => update({ model })}
					/>
				</div>
				<label>
					<span>Reasoning effort</span>
					<select
						aria-label="Teammate reasoning effort"
						className="effort-selector"
						value={props.draft.reasoningEffort}
						disabled={fieldsLocked}
						onChange={(event) =>
							update({
								reasoningEffort: event.target
									.value as TeammateEditorDraft["reasoningEffort"],
							})
						}
					>
						<option value="inherit">
							Inherit ({!props.defaultModelSelection || props.defaultModelSelection.effort_source === "unavailable" ? "Unavailable" : props.defaultModelSelection.reasoning_effort ? effortDisplayName(props.defaultModelSelection.reasoning_effort) : "Provider default"})
						</option>
						{MODEL_REASONING_EFFORTS.map((value) => (
							<option key={value} value={value}>
								{effortDisplayName(value)}
							</option>
						))}
					</select>
				</label>
			</div>
			<p className="muted">
				The model uses the Default agent provider. Choose an ID that provider
				supports; effort support depends on the provider and model.
			</p>
			<div className="teammate-editor-row">
				<label>
					<span>Tags</span>
					<input
						value={props.draft.tagsText}
						disabled={fieldsLocked}
						onChange={(event) => update({ tagsText: event.target.value })}
						placeholder="code, review"
					/>
				</label>
				<label>
					<span>Max turns</span>
					<input
						value={props.draft.maxTurnsText}
						disabled={fieldsLocked}
						onChange={(event) => update({ maxTurnsText: event.target.value })}
						inputMode="numeric"
						placeholder="inherit"
					/>
				</label>
			</div>
			<fieldset className="teammate-ability-fields">
				<legend>Default abilities</legend>
				<p className="muted">
					Limits for Agents that run as this Teammate: spawned Teammates and AINodes bound to it (a node's own
					ability_request narrows further). Comma-separated ids; <code>*</code> allows everything; <code>none</code> allows nothing; empty inherits from the parent.
				</p>
				{ABILITY_SECTIONS.map((section) => (
					<div className="teammate-editor-row teammate-ability-row" key={section.key}>
						<label>
							<span>{section.label} allow</span>
							<input
								value={props.draft[section.allow]}
								disabled={fieldsLocked}
								onChange={(event) => update({ [section.allow]: event.target.value })}
								placeholder={section.placeholder}
							/>
						</label>
						<label>
							<span>{section.label} deny</span>
							<input
								value={props.draft[section.deny]}
								disabled={fieldsLocked}
								onChange={(event) => update({ [section.deny]: event.target.value })}
								placeholder="none"
							/>
						</label>
					</div>
				))}
			</fieldset>
			{props.error ? (
				<div className="command-error inline-error">{props.error}</div>
			) : null}
			{props.fieldsLocked ? <p className="muted">The server has not confirmed creation. Retry the original request before editing.</p> : null}
			<div className="composer-actions">
				{props.extraActions}
				<button
					type="submit"
					className="primary-button"
					disabled={props.submitting}
				>
					<Save size={15} /> {props.submitLabel}
				</button>
			</div>
		</form>
	);
}
