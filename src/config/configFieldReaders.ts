import type { ConfigDiagnostic } from "./configDiagnostic";

/** Reads an optional boolean config field; `code` keeps each section's own diagnostic code. */
export function optionalBoolean(
	value: unknown,
	path: string,
	diagnostics: ConfigDiagnostic[],
	code: string,
): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		diagnostics.push({
			code,
			message: `${path} must be a boolean.`,
			path,
		});
		return undefined;
	}
	return value;
}
