// biome-ignore-all lint/suspicious/noArrayIndexKey: match segments are immutable ordered slices.

import { DropdownOmissionNote } from "../operations/operationDetailParts";
import type { SearchOperationRecordDTO } from "../../server";
import type {
	ToolDropdownBudget,
} from "../operations/toolDropdownBudget";
import { type ThemeName, useTheme } from "./theme";

/**
 * Classic keeps the "path:line — text" list. Notebook groups Grep rows by file
 * with a line-number column. Both consume the same budgeted rows.
 */
export function SearchResultList(props: {
	records: readonly SearchOperationRecordDTO[];
	budget?: ToolDropdownBudget;
	toolTruncated?: boolean;
	/** Overrides the browser theme, e.g. for views outside the conversation. */
	theme?: ThemeName;
}) {
	const activeTheme = useTheme().theme;
	return (props.theme ?? activeTheme) === "notebook" ? (
		<NotebookSearchResultList {...props} />
	) : (
		<ClassicSearchResultList {...props} />
	);
}

function ClassicSearchResultList(props: {
	records: readonly SearchOperationRecordDTO[];
	budget?: ToolDropdownBudget;
	toolTruncated?: boolean;
}) {
	const rows = budgetSearchResultRows(props.records, props.budget).map(
		({ record, visibleLocation, visibleText, truncated }) => (
			<li
				data-testid="search-result-record"
				key={`${record.ordinal}:${record.path}`}
			>
				<code className="search-result-location">{visibleLocation}</code>
				{visibleText !== undefined ? (
					<>
						<span className="search-result-separator" aria-hidden="true">
							—{" "}
						</span>
						<code className="search-result-text">
							<SearchMatchedText
								sourceText={record.text}
								text={visibleText}
								spans={record.match_spans}
							/>
						</code>
					</>
				) : null}
				{truncated || record.text_truncated ? (
					<span className="search-result-truncated" title="Line truncated">
						…
					</span>
				) : null}
			</li>
		),
	);
	const omission = props.budget?.omission();
	return rows.length > 0 || omission || props.toolTruncated ? (
		<>
			{rows.length > 0 ? <ul className="search-result-list">{rows}</ul> : null}
			<DropdownOmissionNote statusRole={false}
				omission={omission}
				toolTruncated={props.toolTruncated}
			/>
		</>
	) : null;
}

function NotebookSearchResultList(props: {
	records: readonly SearchOperationRecordDTO[];
	budget?: ToolDropdownBudget;
	toolTruncated?: boolean;
}) {
	const groups = groupSearchResultRows(
		budgetSearchResultRows(props.records, props.budget),
	);
	const omission = props.budget?.omission();
	return groups.length > 0 || omission || props.toolTruncated ? (
		<>
			{groups.length > 0 ? (
				<div className="search-result-groups">
					{groups.map((group) =>
						group.kind === "paths" ? (
							<ul
								className="search-result-list search-result-paths"
								key={`paths:${group.rows[0]?.record.ordinal}`}
							>
								{group.rows.map((row) => (
									<li
										data-testid="search-result-record"
										key={`${row.record.ordinal}:${row.record.path}`}
									>
										<code className="search-result-location">
											{row.visibleLocation}
										</code>
										<SearchRowTruncation row={row} />
									</li>
								))}
							</ul>
						) : (
							<section
								className="search-result-group"
								data-testid="search-result-group"
								key={`file:${group.rows[0]?.record.ordinal}`}
							>
								<code className="search-result-file">{group.path}</code>
								<ul className="search-result-list search-result-lines">
									{group.rows.map((row) => (
										<li
											data-testid="search-result-record"
											key={`${row.record.ordinal}:${row.record.path}`}
										>
											<code
												className="search-result-line-number"
												title={searchResultLocation(row.record)}
											>
												{row.record.line}
											</code>
											<code className="search-result-text">
												{row.visibleText !== undefined ? (
													<SearchMatchedText
														sourceText={row.record.text}
														text={row.visibleText}
														spans={row.record.match_spans}
													/>
												) : null}
												<SearchRowTruncation row={row} />
											</code>
										</li>
									))}
								</ul>
							</section>
						),
					)}
				</div>
			) : null}
			<DropdownOmissionNote statusRole={false}
				omission={omission}
				toolTruncated={props.toolTruncated}
			/>
		</>
	) : null;
}

type SearchResultRow = ReturnType<typeof budgetSearchResultRows>[number];

type SearchResultGroup =
	| { kind: "file"; path: string; rows: SearchResultRow[] }
	| { kind: "paths"; rows: SearchResultRow[] };

/**
 * Grep rows with a line become one group per consecutive file; path-only rows
 * (Glob, files-with-matches) stay one path per line. Grouping never reorders.
 */
function groupSearchResultRows(
	rows: readonly SearchResultRow[],
): SearchResultGroup[] {
	const groups: SearchResultGroup[] = [];
	for (const row of rows) {
		const last = groups.at(-1);
		if (row.record.line === undefined) {
			if (last?.kind === "paths") last.rows.push(row);
			else groups.push({ kind: "paths", rows: [row] });
		} else if (last?.kind === "file" && last.path === row.record.path) {
			last.rows.push(row);
		} else {
			groups.push({ kind: "file", path: row.record.path, rows: [row] });
		}
	}
	return groups;
}

function SearchRowTruncation(props: { row: SearchResultRow }) {
	return props.row.truncated || props.row.record.text_truncated ? (
		<span className="search-result-truncated" title="Line truncated">
			…
		</span>
	) : null;
}

export function budgetSearchResultRows(
	records: readonly SearchOperationRecordDTO[],
	budget?: ToolDropdownBudget,
) {
	return records.flatMap((record) => {
		const location = searchResultLocation(record);
		const locationSelection = budget
			? budget.takeText(location, {
					record: true,
					minimumVisibleCharacters: location.length,
					omittedSuffix: record.text,
				})
			: { text: location, truncated: false };
		const visibleLocation = locationSelection.text;
		if (!visibleLocation) return [];
		const textSelection = budget
			? budget.takeText(record.text)
			: { text: record.text, truncated: false };
		return [
			{
				record,
				visibleLocation,
				visibleText: textSelection.text,
				truncated: locationSelection.truncated || textSelection.truncated,
			},
		];
	});
}

export function SearchMatchedText(props: {
	text: string;
	sourceText?: string;
	spans?: readonly { start: number; end: number; text: string }[];
}) {
	const sourceText = props.sourceText ?? props.text;
	const validated = validSourceSpans(sourceText, props.spans);
	const spans = validated?.filter((span) => span.end <= props.text.length);
	if (!spans) return props.text;
	const segments: React.ReactNode[] = [];
	let cursor = 0;
	for (const span of spans) {
		if (span.start > cursor)
			segments.push(props.text.slice(cursor, span.start));
		segments.push(
			<mark className="search-match" key={`${span.start}:${span.end}`}>
				{span.text}
			</mark>,
		);
		cursor = span.end;
	}
	if (cursor < props.text.length) segments.push(props.text.slice(cursor));
	return segments;
}

function searchResultLocation(record: SearchOperationRecordDTO): string {
	return `${record.path}${record.line === undefined ? "" : `:${record.line}`}${record.column === undefined ? "" : `:${record.column}`}`;
}

function validSourceSpans(
	text: string,
	spans: readonly { start: number; end: number; text: string }[] | undefined,
) {
	if (!spans?.length) return undefined;
	let previousEnd = 0;
	for (const span of spans) {
		if (
			!Number.isSafeInteger(span.start) ||
			!Number.isSafeInteger(span.end) ||
			span.start < previousEnd ||
			span.end <= span.start ||
			span.end > text.length ||
			text.slice(span.start, span.end) !== span.text
		) {
			return undefined;
		}
		previousEnd = span.end;
	}
	return spans;
}
