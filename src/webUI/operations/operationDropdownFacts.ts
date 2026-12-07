import type { OperationDetailView } from "../../server";
import { displayStatusText } from "../components/statusText";
import { consumeToolDropdownValue, type ToolDropdownBudget } from "./toolDropdownBudget";

export type DropdownField = {
	label: string;
	value: string | number;
};

type SearchOperationDetailView = Extract<
	OperationDetailView,
	{ kind: "search" }
>;

type TypeScriptOperationDetailView = Extract<
	OperationDetailView,
	{ kind: "typescript" }
>;

type ShellOperationDetailView = Extract<OperationDetailView, { kind: "shell" }>;

/** Shell rendering and Detailed availability consume the same ordered fields. */
export function takeShellDropdown(
	budget: ToolDropdownBudget,
	view: ShellOperationDetailView,
	compactTarget?: string,
	output?: { console?: string },
) {
	const process = view.process;
	const terminal = process?.terminal ?? view.foreground_result?.terminal;
	// Failure information must survive a long command or output preview.
	const error = budget.takeText(view.error?.message, { record: true });
	const command =
		view.command && compactTarget !== view.command
			? budget.takeText(view.command, { record: true })
			: { truncated: false };
	// The console text has both streams in arrival order; older records keep them apart.
	const console = budget.takeText(output?.console, { record: true });
	const stderr = output?.console === undefined
		? budget.takeText(process?.stderr?.tail ?? view.foreground_result?.stderr?.text, { record: true })
		: { truncated: false };
	const stdout = output?.console === undefined
		? budget.takeText(process?.stdout?.tail ?? view.foreground_result?.stdout?.text, { record: true })
		: { truncated: false };
	const readiness = budget.takeStructured(process?.readiness_value);
	const facts = definedFields([
		{
			label: "Working directory",
			value: view.cwd_summary?.relative_path ?? view.cwd_summary?.display_name,
		},
		{ label: "Exit", value: shellTerminalExitCode(terminal) },
		{ label: "Signal", value: shellTerminalSignal(terminal) },
		{
			label: "Timed out",
			value: terminal?.kind === "timeout" ? "yes" : undefined,
		},
	]).flatMap((fact) => {
		const selected = takeDropdownField(budget, fact);
		return selected ? [selected] : [];
	});
	budget.addPersistedOmission({
		characters:
			(view.command_omitted_chars ?? 0) +
			(view.shell_omitted_chars ?? 0) +
			(process?.readiness_value_omitted_chars ?? 0) +
			(process?.stdout?.tail_omitted_chars ?? view.foreground_result?.stdout?.omitted_chars ?? 0) +
			(process?.stderr?.tail_omitted_chars ?? view.foreground_result?.stderr?.omitted_chars ?? 0) +
			(view.error?.message_omitted_chars ?? 0),
		records: process?.readiness_value_omitted_records,
	});
	return { command, console, stdout, stderr, readiness, facts, error };
}

export function shellTerminalExitCode(
	terminal: NonNullable<ShellOperationDetailView["process"]>["terminal"],
): number | undefined {
	return terminal?.kind === "exit" || terminal?.kind === "timeout"
		? terminal.exit_code
		: undefined;
}

export function shellTerminalSignal(
	terminal: NonNullable<ShellOperationDetailView["process"]>["terminal"],
): string | undefined {
	return terminal?.kind === "signal" || terminal?.kind === "timeout"
		? terminal.signal
		: undefined;
}

export function searchDropdownFields(
	view: SearchOperationDetailView,
): DropdownField[] {
	return definedFields([
		{
			label: "Mode",
			value:
				view.search_kind === "grep"
					? view.regex
						? "Regular expression"
						: "Literal"
					: "Glob",
		},
		{
			label: "Case",
			value:
				view.case_sensitive === undefined
					? undefined
					: view.case_sensitive
						? "Sensitive"
						: "Insensitive",
		},
		{
			label: "Working directory",
			value: view.cwd_summary?.relative_path ?? view.cwd_summary?.display_name,
		},
		{ label: "Include", value: view.include_patterns?.join(", ") },
		{ label: "Exclude", value: view.exclude_patterns?.join(", ") },
		{ label: "Ignore mode", value: view.ignore_mode },
	]);
}

function typeScriptDropdownFields(
	view: TypeScriptOperationDetailView,
): DropdownField[] {
	const diagnostics = view.diagnostics;
	return definedFields([
		{ label: "Entrypoint", value: view.entrypoint },
		{ label: "Reads", value: view.reads_variables?.join(", ") },
		{ label: "Writes", value: view.writes_variables?.join(", ") },
		{
			label: "Result",
			value: view.result
				? `${displayStatusText(view.result.value_kind)} result`
				: view.has_result
					? "Recorded"
					: "No result",
		},
		{ label: "Values written", value: view.result?.write_count },
		{
			label: "Diagnostics",
			value: diagnostics
				? `${diagnostics.count} (${diagnostics.severity_counts.error} errors, ${diagnostics.severity_counts.warning} warnings)`
				: undefined,
		},
	]);
}

function typeScriptDiagnosticCodesText(
	view: TypeScriptOperationDetailView,
): string | undefined {
	return view.diagnostics?.codes.length
		? `Codes: ${view.diagnostics.codes.join(", ")}`
		: undefined;
}

/** Shared by the preview and its full-detail availability check. */
export function takeTypeScriptDropdown(
	budget: ToolDropdownBudget,
	view: TypeScriptOperationDetailView,
) {
	const diagnosticsValue = consumeToolDropdownValue(budget, view.diagnostics_value);
	const resultValue = consumeToolDropdownValue(budget, view.result_value);
	const diagnosticCodes = budget.takeText(typeScriptDiagnosticCodesText(view), { record: true });
	const source = budget.takeText(view.source_preview, { record: true });
	const inputValue = consumeToolDropdownValue(budget, view.input_value);
	const facts = typeScriptDropdownFields(view).flatMap((fact) => {
		const selected = takeDropdownField(budget, fact);
		return selected ? [selected] : [];
	});
	budget.addPersistedOmission({
		records: view.input_value_omitted_records,
		characters: view.input_value_omitted_chars,
	});
	return { diagnosticsValue, resultValue, diagnosticCodes, source, inputValue, facts };
}

export function takeDropdownField(
	budget: ToolDropdownBudget,
	fact: DropdownField,
): DropdownField | undefined {
	const prefix = `${fact.label}: `;
	const selected = budget.takeText(`${prefix}${String(fact.value)}`, {
		record: true,
		minimumVisibleCharacters: prefix.length + 1,
	});
	if (!selected.text?.startsWith(prefix)) return undefined;
	const visibleValue = selected.text.slice(prefix.length);
	return visibleValue ? { label: fact.label, value: visibleValue } : undefined;
}

function definedFields(
	facts: readonly {
		label: string;
		value: string | number | undefined;
	}[],
): DropdownField[] {
	return facts.filter(
		(fact): fact is DropdownField =>
			fact.value !== undefined && fact.value !== "",
	);
}
