import { RotateCcw } from "lucide-react";
import type { SettingsFieldDTO } from "../../server";
import { ModelSelector } from "./modelSelector";
import type { SettingsScope } from "./settingsClient";
import { McpSettingsField } from "./settingsMcp";
import { fieldInput, inheritedDisplayValue, type SettingDraft } from "./settingsDraft";

export function SettingsField(props: {
	field: SettingsFieldDTO;
	scope: SettingsScope;
	draft?: SettingDraft;
	disabled: boolean;
	onChange: (draft: SettingDraft) => void;
}) {
	if (props.field.type === "mcp_servers") return <McpSettingsField {...props} />;
	const { field, scope, draft } = props;
	const id = `setting-${field.key}`;
	const value = fieldInput(field, scope, draft);
	const authored =
		scope === "global" ? field.global_value : field.project_value;
	const hasGlobal =
		field.type === "secret"
			? field.global_secret_set
			: field.global_value !== undefined;
	const hasProject =
		field.type === "secret"
			? field.project_secret_set
			: field.project_value !== undefined;
	const overridden = draft
		? "input" in draft
		: field.type === "secret"
			? scope === "global"
				? hasGlobal
				: hasProject
			: authored !== undefined;
	const inheriting = scope === "project" && !overridden;
	const source = overridden
		? scope === "global"
			? "Global"
			: "Project"
		: scope === "project" && field.project_local_override
			? "Local"
			: scope === "project" && hasGlobal
				? "Global"
				: "Default";
	const effective = field.effective_value;
	const shadowed =
		(scope === "global" && (hasProject || field.project_local_override === true)) ||
		(scope === "project" && field.project_local_override === true);
	const credential = draft
		? undefined
		: scope === "global"
			? field.global_credential_status
			: field.credential_status;
	return (
		<div
			className={`settings-field${draft ? " is-modified" : ""}`}
			data-setting-key={field.key}
		>
			<div className="settings-field-copy">
				<div className="settings-field-title">
					<label htmlFor={inheriting ? `${id}-source` : id}>
						{field.label}
					</label>
					{draft || source !== "Default" ? <span
						className={`settings-source settings-source-${source.toLowerCase()}`}
					>
						{draft ? "Unsaved" : source}
					</span> : null}
				</div>
				<p id={`${id}-help`}>{field.description}</p>
				{shadowed ? (
					<span className="settings-inheritance">
						This project overrides this value
						{effective === null && field.allow_unlimited ? ": Unlimited" : effective !== undefined && effective !== null
							? `: ${Array.isArray(effective) ? effective.join(", ") : String(effective)}`
							: ""}
						.
					</span>
				) : null}
				{credential ? (
					<span className="settings-credential">
						{credential === "configured"
							? "API Key is configured"
							: credential === "codex_login"
								? "Uses local Codex OAuth"
								: credential === "claude_oauth"
									? "Uses local Claude Code OAuth"
									: "No API Key configured"}
					</span>
				) : null}
			</div>
			<div className="settings-field-control">
				{scope === "project" ? (
					<select
						id={`${id}-source`}
						aria-label={`${field.label} source`}
						value={inheriting ? "inherit" : "override"}
						disabled={props.disabled}
						onChange={(event) =>
							props.onChange(
								event.target.value === "inherit"
									? { reset: true }
									: { input: value },
							)
						}
					>
						<option value="inherit">Inherit ({inheritedDisplayValue(field, scope)})</option>
						<option value="override">Override in Project</option>
					</select>
				) : null}
				{inheriting ? (
					<output
						className="settings-inherited-value"
						aria-label={`${field.label} inherited value`}
					>
						<span>Inherited value</span>
						<strong>{inheritedDisplayValue(field)}</strong>
					</output>
				) : field.type === "number" && field.allow_unlimited ? (
					<>
						<select
							id={id}
							value={value === null ? "unlimited" : "limited"}
							aria-describedby={`${id}-help`}
							disabled={props.disabled}
							onChange={(event) => props.onChange({
								input: event.target.value === "unlimited" ? null : String(field.min ?? 1),
							})}
						>
							<option value="unlimited">Unlimited</option>
							<option value="limited">Set a limit</option>
						</select>
						{value === null ? null : (
							<input
								id={`${id}-limit`}
								type="number"
								aria-label={`${field.label} limit`}
								aria-describedby={`${id}-help`}
								min={field.min}
								max={field.max}
								step={1}
								value={String(value)}
								disabled={props.disabled}
								onChange={(event) => props.onChange({ input: event.target.value })}
							/>
						)}
					</>
				) : field.type === "string" && field.options ? (
					<ModelSelector
						key={scope}
						resetCustom={Boolean(draft && "reset" in draft)}
						id={id}
						label={field.label}
						value={overridden ? String(value) : ""}
						emptyLabel={`Inherit (${inheritedDisplayValue(field, scope)})`}
						options={field.options}
						describedBy={`${id}-help`}
						disabled={props.disabled}
						onChange={(input) => props.onChange({ input })}
						onInherit={() => props.onChange({ reset: true })}
					/>
				) : field.type === "boolean" ? (
					<button
						id={id}
						type="button"
						role="switch"
						aria-checked={value === true}
						aria-describedby={`${id}-help`}
						className="settings-switch"
						disabled={props.disabled}
						onClick={() => props.onChange({ input: value !== true })}
					>
						<span />
					</button>
				) : field.type === "select" ? (
					<select
						id={id}
						value={scope === "global" && !overridden ? "" : String(value)}
						aria-describedby={`${id}-help`}
						disabled={props.disabled}
						onChange={(event) => props.onChange(event.target.value === "" ? { reset: true } : { input: event.target.value })}
					>
						{scope === "global" ? <option value="">Inherit ({inheritedDisplayValue(field, scope)})</option> : null}
						{String(value) && !field.options?.some((option) => option.value === value) ? (
							<option value={String(value)}>
								{value ||
									(field.key.endsWith("reasoning_effort")
										? "Provider default"
										: "Not configured")}
							</option>
						) : null}
						{field.options?.map((option) => (
							<option value={option.value} key={option.value}>
								{option.label}
							</option>
						))}
					</select>
				) : field.type === "string_list" ? (
					<textarea
						id={id}
						value={String(value)}
						rows={3}
						aria-describedby={`${id}-help`}
						placeholder="One path per line"
						disabled={props.disabled}
						onChange={(event) => props.onChange({ input: event.target.value })}
					/>
				) : field.type === "model_proxies" || field.type === "custom_providers" ? (
					<input
						id={id}
						type="text"
						value="Managed in Models & Providers"
						aria-describedby={`${id}-help`}
						readOnly
						disabled
					/>
				) : (
					<input
						id={id}
						type={
							field.type === "secret"
								? "password"
								: field.type === "number"
									? "number"
									: "text"
						}
						min={field.min}
						max={field.max}
						step={field.type === "number" ? 1 : undefined}
						value={String(value)}
						aria-describedby={`${id}-help`}
						placeholder={
							field.type === "secret"
								? credential === "configured"
									? "Key saved · enter to replace"
									: "Enter API Key"
								: "Not configured"
						}
						autoComplete="off"
						spellCheck={false}
						disabled={props.disabled}
						onChange={(event) => props.onChange({ input: event.target.value })}
					/>
				)}
				<button
					type="button"
					className="settings-reset"
					title={
						scope === "project" ? "Remove project override" : "Reset to default"
					}
					aria-label={`Reset ${field.label}`}
					disabled={props.disabled || !overridden}
					onClick={() => props.onChange({ reset: true })}
				>
					<RotateCcw size={13} aria-hidden="true" />{" "}
					{scope === "project" ? "Inherit" : "Reset"}
				</button>
			</div>
		</div>
	);
}
