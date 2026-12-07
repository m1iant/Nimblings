/**
 * What marks a Shell process whose Operation was ended by a Stop (or by the stop of something above it) before the host
 * confirmed the real process gone. Three diagnostics write it: the page's own Stop (`shell_stop_requested`), the lifecycle
 * cleanup of a Flow / Session / Turn / recovery (`observation_kind` stop_fence), and the stop fence of an ancestor Turn
 * (`ancestor_cancelled` / `ancestor_interrupted`, written when a Turn above the command is stopped). All three leave the process in
 * the same state: the Operation is finished, the host may still hold the process (Stop failed) and, after a restart, nobody can
 * say. The idle reader, Processes and the Agent Stop read this one rule, so a Stop of any of the three kinds is retried and
 * settled the same way.
 */
export function isShellStopFenceDiagnostics(code: string | null | undefined, observationKind: string | null | undefined): boolean {
	return code === "shell_stop_requested" || observationKind === "stop_fence" || isAncestorStopCode(code);
}

export function isAncestorStopCode(code: string | null | undefined): boolean {
	return typeof code === "string" && code.startsWith("ancestor_");
}

/** The same rule as SQL over a `shell_processes` row aliased `alias`. */
export function shellStopFenceSql(alias: string): string {
	const diagnostics = `${alias}.diagnostics_json`;
	return `(json_extract(${diagnostics}, '$.code') = 'shell_stop_requested'
		OR json_extract(${diagnostics}, '$.observation_kind') = 'stop_fence'
		OR json_extract(${diagnostics}, '$.code') LIKE 'ancestor\\_%' ESCAPE '\\')`;
}
