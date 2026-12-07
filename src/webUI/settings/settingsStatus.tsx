import { Check, Clock3, LoaderCircle, Pencil } from "lucide-react";
import type { SettingsReadDTO } from "../../server";

export function settingsStatus(input: {
	data?: SettingsReadDTO;
	dirty: number;
	scope?: "global" | "project";
	saving: boolean;
	applying: boolean;
}) {
	const prefix = `${input.scope === "project" ? "Project" : "Global"} settings · `;
	if (input.applying || input.data?.runtime?.state === "applying")
		return {
			state: "applying",
			label: `${prefix}applying…`,
		} as const;
	if (input.saving)
		return {
			state: "saving",
			label: `${prefix}saving…`,
		} as const;
	if (input.dirty)
		return {
			state: "dirty",
			label: `${prefix}${input.dirty} unsaved change${input.dirty === 1 ? "" : "s"}`,
		} as const;
	if (!input.data)
		return {
			state: "loading",
			label: `${prefix}loading…`,
		} as const;
	if (input.data.restart_required || input.data.runtime?.state === "pending")
		return {
			state: "pending",
			label: input.data.runtime?.apply_supported
				? `${prefix}saved, not applied yet — Apply to use them in this project`
				: `${prefix}saved, not applied yet — Restart this host to activate saved settings.`,
		} as const;
	return {
		state: "applied",
		label: `${prefix}saved and applied`,
	} as const;
}

export function SettingsRuntimeStatus(
	props: Parameters<typeof settingsStatus>[0],
) {
	const status = settingsStatus(props);
	const Icon =
		status.state === "applied"
			? Check
			: status.state === "dirty"
				? Pencil
				: status.state === "applying" || status.state === "saving"
					? LoaderCircle
					: Clock3;
	return (
		<div
			className={`settings-runtime-status settings-state-${status.state}`}
			role="status"
			aria-label="Settings application status"
		>
			<span className="settings-state-label">
				<Icon
					size={14}
					className={
						status.state === "applying" || status.state === "saving"
							? "settings-spinner"
							: undefined
					}
				/>
				{status.label}
			</span>
		</div>
	);
}
