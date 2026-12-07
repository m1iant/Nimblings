// biome-ignore-all lint/suspicious/noArrayIndexKey: parsed diff rows are immutable and may contain duplicate content.
import type { OperationDetailView } from "../../server";
import { Detail } from "../components/detailItem";
import {
	DetailSection,
	DropdownOmissionNote,
	FailureLimitNote,
	dropdownDetail,
} from "./operationDetailParts";
import { displayStatusText } from "../components/statusText";
import {
	DROPDOWN_BUDGET_LIMITS,
	type ToolDropdownBudget,
} from "./toolDropdownBudget";

export function FileChangeOperationDetails(props: {
	view: Extract<OperationDetailView, { kind: "file_change" }>;
}) {
	const target =
		props.view.target_path?.relative_path ??
		props.view.target_path?.display_name;
	return (
		<div
			className="tool-detail-stack file-change-detail"
			data-testid="file-change-detail"
			data-file-change-kind={props.view.change_kind}
		>
			{props.view.error?.message ? (
				<DetailSection title="Diagnostics" tone="danger" flat>
					<p>{props.view.error.message}</p>
					<FailureLimitNote error={props.view.error} />
				</DetailSection>
			) : null}
			{props.view.diff_preview ? (
				renderFileChangeDiffs({ view: props.view, fallbackPath: target })
			) : (
				<p className="muted">No readable diff was recorded.</p>
			)}
			{/* Path and action are in the diff header; only facts the diff does not show remain. */}
			{props.view.created !== undefined || props.view.bytes_written !== undefined || props.view.replacements !== undefined ? (
				<div className="detail-grid compact">
					<Detail label="Created" value={props.view.created === undefined ? undefined : props.view.created ? "yes" : "no"} />
					<Detail label="Bytes written" value={props.view.bytes_written} />
					<Detail label="Replacements" value={props.view.replacements} />
				</div>
			) : null}
		</div>
	);
}

function displayFileChangeKind(
	kind: Extract<OperationDetailView, { kind: "file_change" }>["change_kind"],
): string {
	return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function FileChangeDropdown(props: {
	budget: ToolDropdownBudget;
	view: Extract<OperationDetailView, { kind: "file_change" }>;
}) {
	const target =
		props.view.target_path?.relative_path ??
		props.view.target_path?.display_name;
	const hasDiffPreview = Boolean(props.view.diff_preview);
	props.budget.addPersistedOmission({
		characters: props.view.error?.message_omitted_chars,
	});
	const error = props.budget.takeText(props.view.error?.message, {
		record: true,
	});
	// The visible change owns the shared preview budget before auxiliary facts.
	const diffs = renderFileChangeDiffs({
		budget: props.budget,
		view: props.view,
		fallbackPath: target,
	});
	const facts = [
		!hasDiffPreview ? dropdownDetail(props.budget, "Target", target) : null,
		dropdownDetail(
			props.budget,
			"Action",
			displayFileChangeKind(props.view.change_kind),
		),
		dropdownDetail(props.budget, "Bytes written", props.view.bytes_written),
		dropdownDetail(props.budget, "Replacements", props.view.replacements),
	].filter(Boolean);
	return (
		<div
			className="inline-operation-body inline-file-change"
			data-testid="file-change-detail"
			data-file-change-kind={props.view.change_kind}
		>
			{error.text ? (
				<p className="inline-operation-error">{error.text}</p>
			) : null}
			{diffs}
			{facts.length ? <div className="detail-grid compact">{facts}</div> : null}
			<DropdownOmissionNote
				omission={props.budget.omission()}
				toolTruncated={Boolean(props.view.diff_preview?.truncated)}
			/>
		</div>
	);
}

type FileDiffLine = {
	kind: "addition" | "deletion" | "context" | "hunk" | "meta";
	oldLine?: number;
	newLine?: number;
	sign: string;
	text: string;
};

function renderFileChangeDiffs(props: {
	view: Extract<OperationDetailView, { kind: "file_change" }>;
	fallbackPath?: string;
	budget?: ToolDropdownBudget;
}) {
	const allPreviews = [
		...(props.view.diff_preview
			? [
					{
						path: props.fallbackPath,
						action: props.view.created ? "create" : props.view.change_kind,
						preview: props.view.diff_preview,
					},
				]
			: []),
	];
	const previews = props.budget
		? allPreviews.flatMap((item) => {
				const path = item.path ?? props.fallbackPath ?? "Changed files";
				props.budget?.addPersistedOmission({
					characters: item.preview.omitted_chars,
				});
				const excerpt = changeCenteredDiffExcerpt(item.preview.text);
				props.budget?.addPersistedOmission({
					lines: excerpt.omittedLines,
					characters: item.preview.text.length - excerpt.text.length,
				});
				const combined = `${path}\n${excerpt.text}`;
				const selected = props.budget?.takeText(combined, {
					record: true,
					minimumVisibleCharacters: Math.min(combined.length, path.length + 2),
				});
				if (!selected?.text) return [];
				const separator = selected.text.indexOf("\n");
				if (separator < 0) return [];
				const visibleText = selected.text.slice(separator + 1);
				return [
					{
						...item,
						path: selected.text.slice(0, separator),
						preview: {
							text: visibleText,
							truncated: selected.truncated || excerpt.omittedLines > 0 || item.preview.truncated,
							omitted_chars:
								item.preview.omitted_chars +
								Math.max(0, item.preview.text.length - excerpt.text.length) +
								Math.max(0, excerpt.text.length - visibleText.length),
						},
					},
				];
			})
		: allPreviews;
	if (allPreviews.length === 0) return null;
	return (
		<div className="file-diff-stack">
			{previews.map((item, index) => (
				<FileDiffViewer
					key={`${item.path ?? "change"}:${index}`}
					path={item.path ?? props.fallbackPath ?? "Changed files"}
					action={item.action}
					preview={item.preview}
					showTruncationNote={!props.budget}
				/>
			))}
		</div>
	);
}

/** Keep the first changed lines in a compact inline excerpt even after long context. */
function changeCenteredDiffExcerpt(text: string): { text: string; omittedLines: number } {
	const lines = text.replaceAll("\r\n", "\n").split("\n");
	const firstChange = lines.findIndex((line) =>
		(line.startsWith("+") && !line.startsWith("+++")) ||
		(line.startsWith("-") && !line.startsWith("---")),
	);
	if (firstChange < 0) return { text, omittedLines: 0 };
	let hunkIndex = firstChange - 1;
	while (hunkIndex >= 0 && !/^@@ -\d+/.test(lines[hunkIndex] ?? "")) hunkIndex -= 1;
	if (hunkIndex < 0 || (firstChange - hunkIndex <= 4 && text.length <= 1_200))
		return { text, omittedLines: 0 };
	const hunk = lines[hunkIndex]?.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
	if (!hunk) return { text, omittedLines: 0 };
	let changeEnd = firstChange + 1;
	while (changeEnd < lines.length && /^[+-]/.test(lines[changeEnd] ?? "") && !/^(\+\+\+|---)/.test(lines[changeEnd] ?? "")) changeEnd += 1;
	const changeLength = lines.slice(firstChange, changeEnd).join("\n").length;
	const contextAllowance = Math.min(240, Math.max(0, DROPDOWN_BUDGET_LIMITS.characters - changeLength - 250));
	let start = Math.max(hunkIndex + 1, firstChange - 2);
	while (start < firstChange && lines.slice(start, firstChange).join("\n").length > contextAllowance) start += 1;
	let oldLine = Number(hunk[1]);
	let newLine = Number(hunk[2]);
	for (let index = hunkIndex + 1; index < start; index += 1) {
		const sign = lines[index]?.[0];
		if (sign !== "+") oldLine += 1;
		if (sign !== "-") newLine += 1;
	}
	let end = Math.min(lines.length, changeEnd + 2);
	const nextHunk = lines.findIndex((line, index) => index > firstChange && /^@@ -\d+/.test(line));
	if (nextHunk >= 0) end = Math.min(end, nextHunk);
	const selectedLines = lines.slice(start, end);
	const oldCount = selectedLines.filter((line) => line.startsWith(" ") || line.startsWith("-")).length;
	const newCount = selectedLines.filter((line) => line.startsWith(" ") || line.startsWith("+")).length;
	const excerpt = [`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`, ...selectedLines].join("\n");
	return { text: excerpt, omittedLines: Math.max(0, lines.length - (end - start + 1)) };
}

function FileDiffViewer(props: {
	path: string;
	action?: string;
	preview: { text: string; truncated: boolean; omitted_chars: number };
	showTruncationNote?: boolean;
}) {
	const lines = parseUnifiedDiff(props.preview.text);
	const additions = lines.filter((line) => line.kind === "addition").length;
	const deletions = lines.filter((line) => line.kind === "deletion").length;
	const limited = props.showTruncationNote === false || props.preview.truncated;
	return (
		<section className="file-diff-viewer" data-testid="file-diff-preview">
			<header className="file-diff-header">
				<span className="file-diff-path">{props.path}</span>
				<span
					className="file-diff-stats"
					role="status"
					aria-label={`${limited ? "Shown: " : ""}${additions} additions, ${deletions} deletions`}
				>
					{props.action ? (
						<span className="file-diff-action">
							{displayStatusText(props.action)}
						</span>
					) : null}
					{additions || deletions ? (
						<>
							{limited ? <span className="diff-stat-scope">Shown</span> : null}
							<span className="diff-stat-additions">+{additions}</span>
							<span className="diff-stat-deletions">-{deletions}</span>
						</>
					) : (
						<span className="diff-stat-scope">{limited ? "Change outside preview" : "No line changes"}</span>
					)}
				</span>
			</header>
			<div className="file-diff-lines">
				{lines.map((line, index) => (
					<div
						className={`file-diff-line ${line.kind}`}
						data-diff-line-kind={line.kind}
						key={`${index}:${line.oldLine ?? ""}:${line.newLine ?? ""}`}
					>
						<span className="diff-line-number">{line.oldLine ?? ""}</span>
						<span className="diff-line-number">{line.newLine ?? ""}</span>
						<span className="diff-line-sign" aria-hidden="true">
							{line.sign}
						</span>
						<code>{line.text || "\u00a0"}</code>
					</div>
				))}
			</div>
			{props.preview.truncated && props.showTruncationNote !== false ? (
				<p className="diff-truncation-note">
					Preview truncated · {props.preview.omitted_chars} characters omitted
				</p>
			) : null}
		</section>
	);
}

function parseUnifiedDiff(text: string): FileDiffLine[] {
	const lines: FileDiffLine[] = [];
	let oldLine: number | undefined;
	let newLine: number | undefined;
	for (const rawLine of text.replaceAll("\r\n", "\n").split("\n")) {
		const hunk = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			lines.push({ kind: "hunk", sign: "", text: rawLine });
			continue;
		}
		if (isUnifiedDiffFileHeader(rawLine)) continue;
		if (
			oldLine !== undefined &&
			newLine !== undefined &&
			rawLine.startsWith("+")
		) {
			lines.push({
				kind: "addition",
				newLine,
				sign: "+",
				text: rawLine.slice(1),
			});
			newLine += 1;
			continue;
		}
		if (
			oldLine !== undefined &&
			newLine !== undefined &&
			rawLine.startsWith("-")
		) {
			lines.push({
				kind: "deletion",
				oldLine,
				sign: "-",
				text: rawLine.slice(1),
			});
			oldLine += 1;
			continue;
		}
		if (
			oldLine !== undefined &&
			newLine !== undefined &&
			rawLine.startsWith(" ")
		) {
			lines.push({
				kind: "context",
				oldLine,
				newLine,
				sign: " ",
				text: rawLine.slice(1),
			});
			oldLine += 1;
			newLine += 1;
			continue;
		}
		if (!rawLine && lines.length > 0) continue;
		lines.push({ kind: "meta", sign: "", text: rawLine });
	}
	return lines;
}

function isUnifiedDiffFileHeader(line: string): boolean {
	return (
		line.startsWith("Index: ") ||
		line.startsWith("===") ||
		line.startsWith("diff --git ") ||
		line.startsWith("--- ") ||
		line.startsWith("+++ ")
	);
}
