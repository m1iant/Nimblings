import { isActiveOperationStatus } from "./operationStatus";
import { DropdownOmissionNote } from "./operationDetailParts";
import { DetailSection } from "./operationDetailParts";
import { DetailLimitNote } from "./operationDetailParts";
import type {
	OperationDetailDTO,
	OperationDetailView,
	OperationDTO,
} from "../../server";
import { ConsoleOutput } from "./consoleOutput";
import {
	takeShellDropdown,
	shellTerminalExitCode,
	shellTerminalSignal,
} from "./operationDropdownFacts";
import { displayStatusText } from "../components/statusText";
import { Detail } from "../components/detailItem";
import { readableToolValue } from "../components/readableToolValue";
import { ShellCommandCode } from "./shellCommandCode";
import type { ShellConsoleText } from "./useShellConsoleOutput";
import {
	ToolDropdownBudget,
} from "./toolDropdownBudget";
import "./tool-detail-layout.css";

type ShellView = Extract<OperationDetailView, { kind: "shell" }>;

export function ShellDetail(props: {
	view: ShellView;
	console?: ShellConsoleText;
	showTerminal?: boolean;
}) {
	const { view } = props;
	const process = view.process;
	const terminal = process?.terminal ?? view.foreground_result?.terminal;
	return (
		<div className="tool-detail-stack shell-detail">
			{view.error?.message ? (
				<DetailSection flat tone="danger">
					<p>{view.error.message}</p>
					{view.error.message_omitted ? (
						<DetailLimitNote
							label="Failure text bounded"
							characters={view.error.message_omitted_chars}
						/>
					) : null}
				</DetailSection>
			) : null}
			<DetailSection flat title="Command">
				{view.command ? <ShellCommandCode command={view.command} /> : null}

				{view.command_omitted ? (
					<DetailLimitNote
						label="Command bounded"
						characters={view.command_omitted_chars}
					/>
				) : null}
				{view.shell_omitted ? (
					<DetailLimitNote
						label="Shell bounded"
						characters={view.shell_omitted_chars}
					/>
				) : null}
			</DetailSection>
			{view.empty_result ? <p>Empty · No matches.</p> : null}
			<DetailSection flat title="Output">
				<ShellOutputBody view={view} console={props.console} />
				{props.showTerminal !== false && shellTerminalLine(terminal) ? (
					<p className="muted shell-terminal-line">{shellTerminalLine(terminal)}</p>
				) : null}
			</DetailSection>
			{process?.readiness_value !== undefined || process?.readiness_value_omitted ? (
				<DetailSection flat title="Readiness">
					{process.readiness_value !== undefined ? (
						<pre className="code-preview">
							{readableToolValue(process.readiness_value)}
						</pre>
					) : null}
					{process?.readiness_value_omitted ? (
						<DetailLimitNote
							label="Readiness bounded"
							characters={process.readiness_value_omitted_chars}
							records={process.readiness_value_omitted_records}
						/>
					) : null}
				</DetailSection>
			) : null}
		</div>
	);
}

/**
 * The command's output: the console text (stdout and stderr in arrival order,
 * with colors) when there is one, else the separate streams of an older record.
 */
function ShellOutputBody(props: { view: ShellView; console?: ShellConsoleText }) {
	const { view } = props;
	const process = view.process;
	if (props.console) {
		return props.console.text ? (
			<>
				<ConsoleOutput text={props.console.text} testId="shell-console-output" />
				{props.console.truncated ? (
					<p className="muted">The middle of a long output is omitted, as in the saved result.</p>
				) : null}
			</>
		) : (
			<p className="muted">{shellIsRunning(view) ? "No output yet." : "No output."}</p>
		);
	}
	const stdout = process?.stdout?.tail ?? view.foreground_result?.stdout?.text;
	const stderr = process?.stderr?.tail ?? view.foreground_result?.stderr?.text;
	const any = Boolean(stdout || stderr || process?.stdout?.truncated || process?.stderr?.truncated ||
		view.foreground_result?.stdout?.truncated || view.foreground_result?.stderr?.truncated);
	if (!any) return <p className="muted">{shellIsRunning(view) ? "No output yet." : "No output."}</p>;
	return (
		<>
			<LegacyShellStream label="stdout" text={stdout}
				truncated={process?.stdout?.truncated || view.foreground_result?.stdout?.truncated}
				omitted={process?.stdout?.tail_omitted || view.foreground_result?.stdout?.omitted}
				omittedChars={process?.stdout?.tail_omitted_chars ?? view.foreground_result?.stdout?.omitted_chars}
			/>
			<LegacyShellStream label="stderr" text={stderr}
				truncated={process?.stderr?.truncated || view.foreground_result?.stderr?.truncated}
				omitted={process?.stderr?.tail_omitted || view.foreground_result?.stderr?.omitted}
				omittedChars={process?.stderr?.tail_omitted_chars ?? view.foreground_result?.stderr?.omitted_chars}
			/>
		</>
	);
}

export function ShellDropdown(props: {
	data: OperationDetailDTO;
	view: ShellView;
	console?: ShellConsoleText;
}) {
	const { view } = props;
	const budget = new ToolDropdownBudget();
	const process = view.process;
	const { command, stdout, stderr, console, readiness, facts, error } =
		takeShellDropdown(budget, view, props.data.operation.compact_target, {
			console: props.console?.text,
		});
	return (
		<div className="inline-operation-body">
			{error.text ? <p className="inline-operation-error">{error.text}</p> : null}
			{command.text ? (
				<div className="shell-command-block">
					<span className="shell-stream-label">Command</span>
					<ShellCommandCode command={command.text} />
				</div>
			) : null}
			{console.text ? (
				<ConsoleOutput text={console.text} testId="shell-console-output" />
			) : (
				<>
					<LegacyShellStream label="stdout" text={stdout.text} />
					<LegacyShellStream label="stderr" text={stderr.text} />
				</>
			)}
			{readiness.text ? <pre className="code-preview">{readiness.text}</pre> : null}
			{facts.length ? (
				<div className="detail-grid compact">
					{facts.map((fact) => (
						<Detail key={fact.label} label={fact.label} value={fact.value} />
					))}
				</div>
			) : null}
			<DropdownOmissionNote pluralize={false}
				omission={budget.omission()}
				toolTruncated={Boolean(
					props.console?.truncated ||
						view.foreground_result?.stdout?.truncated ||
						view.foreground_result?.stderr?.truncated ||
						process?.stdout?.truncated ||
						process?.stderr?.truncated,
				)}
			/>
		</div>
	);
}

export function shellOperationSummary(
	operation: OperationDTO,
	view: ShellView,
): string | undefined {
	const terminal = view.process?.terminal ?? view.foreground_result?.terminal;
	if (terminal?.kind === "exit") return `Exit ${terminal.exit_code}`;
	if (terminal?.kind === "signal") return `Signal ${terminal.signal}`;
	if (terminal?.kind === "timeout") return "Timed out";
	return view.process
		? displayStatusText(view.process.outcome ?? view.process.operation_status)
		: operation.summary || undefined;
}

function shellIsRunning(view: ShellView): boolean {
	const status = view.process?.operation_status ?? view.operation_status;
	return isActiveOperationStatus(status);
}

/** How the process ended, once: exit code, signal or timeout. */
function shellTerminalLine(
	terminal: NonNullable<ShellView["process"]>["terminal"] | undefined,
): string | undefined {
	if (!terminal) return undefined;
	if (terminal.kind === "timeout") {
		const exit = shellTerminalExitCode(terminal);
		return `Timed out${exit !== undefined ? ` · Exit code ${exit}` : ""}`;
	}
	const exit = shellTerminalExitCode(terminal);
	if (exit !== undefined) return `Exit code ${exit}`;
	const signal = shellTerminalSignal(terminal);
	if (signal) return `Ended by ${signal}`;
	if (terminal.kind === "cancelled") return "Stopped";
	if (terminal.kind === "interrupted") return "Interrupted";
	return undefined;
}

/** An older record keeps stdout and stderr apart; their real order is unknown, so none is invented. */
function LegacyShellStream(props: {
	label: "stdout" | "stderr";
	text?: string;
	truncated?: boolean;
	omitted?: boolean;
	omittedChars?: number;
}) {
	return props.text || props.truncated || props.omitted ? (
		<div className="operation-output-block">
			<span className={`shell-stream-label ${props.label}`}>{props.label === "stderr" ? "Error output" : "Output"}</span>
			{props.text ? <ConsoleOutput text={props.text} label={props.label} /> : null}
			{props.truncated ? <p className="muted">{props.label} preview truncated by output policy.</p> : null}
			{props.omitted ? <DetailLimitNote label={`${props.label} tail bounded`} characters={props.omittedChars} /> : null}
		</div>
	) : null;
}
