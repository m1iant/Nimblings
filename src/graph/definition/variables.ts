/** `{{var.name}}` or `{{var.name.key.0.key}}` in a ShellNode command. Other `{{...}}` text is left alone. */
export const SHELL_VARIABLE_PLACEHOLDER = /\{\{\s*var\.([^{}\s]+?)\s*\}\}/g;

/**
 * Characters a ShellNode variable value may contain: letters (any script), digits and `_ - . / : , @ + %`.
 * None of them means anything special to a POSIX shell, so the value is inserted as plain text and reads
 * the same wherever the placeholder stands, inside quotes or not. Spaces, quotes, `$`, backquotes,
 * backslashes, glob and redirection characters, `#`, `=` and the like are refused.
 */
export const SHELL_VARIABLE_VALUE_CHARACTERS = "letters, digits and _ - . / : , @ + %";
const SHELL_VARIABLE_VALUE = /^[\p{L}\p{M}\p{N}_\-./:,@+%]+$/u;

/** Why a variable value cannot go into a ShellNode command, or undefined when it can. */
export function shellVariableValueProblem(value: string): string | undefined {
	if (value.length === 0) return "is an empty string";
	if (SHELL_VARIABLE_VALUE.test(value)) return undefined;
	const bad = [...value].find((character) => !SHELL_VARIABLE_VALUE.test(character)) ?? "";
	return `contains ${JSON.stringify(bad)}; a value may contain only ${SHELL_VARIABLE_VALUE_CHARACTERS}`;
}
