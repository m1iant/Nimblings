import type { SettingsFieldDTO } from "../../server";
import type { SettingsChange, SettingsScope } from "./settingsClient";

export type SettingDraft = { input: string | boolean | null } | { reset: true };

export type SettingsDraft = {
	revision?: string;
	fields: Record<string, SettingDraft>;
};

export function inheritedValue(field: SettingsFieldDTO, scope: SettingsScope) {
	return scope === "global"
		? field.global_inherited_value
		: field.project_inherited_value;
}

export function fieldInput(
	field: SettingsFieldDTO,
	scope: SettingsScope,
	draft?: SettingDraft,
): string | boolean | null {
	if (draft && "input" in draft) return draft.input;
	if (field.type === "secret") return "";
	const scoped = scope === "global" ? field.global_value : field.project_value;
	const fallback =
		scope === "global"
			? field.global_effective_value
			: field.project_local_override
				? field.global_effective_value
				: field.effective_value;
	const value =
		draft && "reset" in draft
			? inheritedValue(field, scope)
			: (scoped === undefined ? fallback : scoped);
	if (field.type === "number" && field.allow_unlimited && value === null) return null;
	if (field.type === "boolean") return value === true;
	if (Array.isArray(value)) return value.join("\n");
	return value === undefined || value === null ? "" : String(value);
}

export function prepareSettingsChanges(
	fields: SettingsFieldDTO[],
	drafts: Record<string, SettingDraft>,
): SettingsChange[] {
	return Object.entries(drafts).map(([key, draft]) => {
		if ("reset" in draft) return { key, reset: true };
		const field = fields.find((item) => item.key === key);
		if (!field)
			throw new Error(
				"A setting changed on the server. Reload settings and try again.",
			);
		if (field.type === "boolean") return { key, value: draft.input === true };
		if (field.type === "number" && field.allow_unlimited && draft.input === null)
			return { key, value: null };
		const input = String(draft.input).trim();
		if (field.type === "number") {
			const value = Number(input);
			if (
				!input ||
				!Number.isSafeInteger(value) ||
				(field.min !== undefined && value < field.min) ||
				(field.max !== undefined && value > field.max)
			) {
				throw new Error(
					`${field.label}: enter a valid whole number${field.min !== undefined ? ` (minimum ${field.min})` : ""}.`,
				);
			}
			return { key, value };
		}
		if (field.type === "string_list")
			return {
				key,
				value: input
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean),
			};
		if (!input)
			throw new Error(
				`${field.label}: enter a value, or use Reset to inherit.`,
			);
		return { key, value: input };
	});
}

export function inheritedDisplayValue(field: SettingsFieldDTO, scope: SettingsScope = "project"): string {
	if (field.type === "secret") {
		const status =
			field.project_inherited_credential_status ??
			field.global_credential_status;
		return status === "configured"
			? "API Key configured"
			: status === "codex_login"
				? "Codex login"
				: "No API Key configured";
	}
	const value = inheritedValue(field, scope);
	if (value === null && field.type === "number" && field.allow_unlimited) return "Unlimited";
	if (value === null || value === undefined)
		return field.key.endsWith("reasoning_effort")
			? "Provider default"
			: "Not configured";
	if (typeof value === "boolean") return value ? "Enabled" : "Disabled";
	if (Array.isArray(value))
		return value.length ? value.join(" · ") : "No additional folders";
	return (
		field.options?.find((option) => option.value === value)?.label ??
		String(value)
	);
}
