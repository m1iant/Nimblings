export type ToolWorkProtectionDetail = {
	scope_key: string;
	target_key: string;
	/** The resource the failing calls kept targeting (file path, graph id, search cwd, …). */
	target_label: string;
	/** The tool whose calls kept failing, e.g. `tool:file.update`; the UI renders it as the subject. */
	tool_id?: string;
	count: number;
	limit: number;
};

/** `tool:file.update` → `file.update`. */
export function toolDisplayName(toolId: string): string {
	return toolId.startsWith("tool:") ? toolId.slice("tool:".length) : toolId;
}

/** A prevented admission is not an executed Tool failure. */
export class ToolWorkProtectionError extends Error {
	readonly code = "TOOL_CONSECUTIVE_FAILURE_LIMIT";
	constructor(readonly detail: ToolWorkProtectionDetail) {
		super(
			detail.tool_id
				? `${toolDisplayName(detail.tool_id)} has failed ${detail.count} consecutive times on ${detail.target_label}. Correct the problem and explicitly retry once.`
				: `${detail.target_label} has failed ${detail.count} consecutive times. Correct the problem and explicitly retry once.`,
		);
		this.name = "ToolWorkProtectionError";
	}
}

export function isToolWorkProtectionError(
	error: unknown,
): error is ToolWorkProtectionError {
	return error instanceof ToolWorkProtectionError;
}
