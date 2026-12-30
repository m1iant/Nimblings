// biome-ignore-all lint/suspicious/noArrayIndexKey: Shiki token lines are immutable ordered output without domain IDs.

import { Maximize2, Minimize2, WrapText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CodeBlockCopyButton } from "streamdown";
import {
	type HighlightResult,
	highlightMessageCode,
	plainMessageCode,
} from "./messageCodeHighlighter";
import type { JsonValue } from "../../core";
import { JsonTreeView, parseJsonTreeText } from "./jsonTreeView";
import {
	exceedsTypeScriptFormatBudget,
	formatTypeScriptForDisplay,
	type TypeScriptFormatKind,
} from "./typeScriptDisplayFormat";

export function SourceCodeViewer(props: {
	code: string;
	language: string;
	startLine?: number;
	highlightLine?: number;
	incomplete?: boolean;
	jsonIncomplete?: boolean;
	sourceTruncated?: boolean;
	formatKind?: TypeScriptFormatKind;
	defaultView?: "original" | "formatted";
	isAnimating?: boolean;
	className?: string;
}) {
	const parsed = jsonDocumentValue(props.code, props.language, Boolean(props.incomplete || props.jsonIncomplete));
	return parsed ? <JsonDocumentViewer {...props} value={parsed.value} /> : <CodeSourceViewer {...props} />;
}

/**
 * Complete JSON renders as a document tree: an object or array, or a JSON string whose
 * content is itself an object or array. Anything else, and any incomplete JSON, renders
 * as source code. Exported so acceptance checks follow the same decision.
 */
export function jsonDocumentValue(code: string, language: string, incomplete: boolean): { value: JsonValue } | undefined {
	const outer = language.toLowerCase() === "json" && !incomplete ? parseJsonTreeText(code, true) : undefined;
	return outer && typeof outer.value === "string" ? parseJsonTreeText(outer.value)
		: outer && outer.value !== null && typeof outer.value === "object" ? outer : undefined;
}

function JsonDocumentViewer(props: Parameters<typeof SourceCodeViewer>[0] & { value: NonNullable<ReturnType<typeof parseJsonTreeText>>["value"] }) {
	const [showSource, setShowSource] = useState(() => props.highlightLine !== undefined);
	return <div className={`json-document-viewer${props.className ? ` ${props.className}` : ""}`}>
		<button type="button" className="text-button json-document-mode" onClick={() => setShowSource(value => !value)}>
			{showSource ? "View tree" : "View source"}
		</button>
		{showSource ? <CodeSourceViewer {...props} /> : <JsonTreeView value={props.value} />}
	</div>;
}

type FormatViewState =
	| { status: "idle" }
	| { status: "loading"; requestKey: string }
	| { status: "ready"; requestKey: string; formatted: string }
	| { status: "failed"; requestKey: string };

function CodeSourceViewer(props: Parameters<typeof SourceCodeViewer>[0]) {
	const [wrapLines, setWrapLines] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const formatKind = props.formatKind ?? "off";
	const requestKey = `${formatKind}\0${props.code}`;
	const formattingEligible = Boolean(
		formatKind !== "off" &&
			!props.incomplete &&
			!props.sourceTruncated &&
			!props.isAnimating &&
			props.highlightLine === undefined &&
			props.startLine === undefined &&
			!exceedsTypeScriptFormatBudget(props.code, "manual"),
	);
	const autoFormatEligible =
		formattingEligible &&
		props.defaultView === "formatted" &&
		!exceedsTypeScriptFormatBudget(props.code, "auto");

	const [manualView, setManualView] = useState<{ requestKey: string; view: "original" | "formatted"; attempt: number } | null>(null);
	const isManualForCurrent = manualView?.requestKey === requestKey;
	const manualAttempt = isManualForCurrent ? manualView.attempt : 0;
	const preferredView: "original" | "formatted" = !formattingEligible
		? "original"
		: isManualForCurrent
			? manualView.view
			: autoFormatEligible
				? "formatted"
				: "original";
	const [formatState, setFormatState] = useState<FormatViewState>({ status: "idle" });

	useEffect(() => {
		if (!formattingEligible || preferredView !== "formatted" || formatKind === "off") return;
		let active = true;
		setFormatState((current) =>
			current.status === "ready" && current.requestKey === requestKey
				? current
				: { status: "loading", requestKey },
		);
		const mode = isManualForCurrent ? "manual" : "auto";
		void formatTypeScriptForDisplay(props.code, formatKind, mode).then((outcome) => {
			if (!active) return;
			if (outcome.ok) {
				setFormatState({ status: "ready", requestKey, formatted: outcome.code });
			} else {
				setFormatState({ status: "failed", requestKey });
			}
		});
		return () => {
			active = false;
		};
	}, [formattingEligible, preferredView, formatKind, props.code, requestKey, isManualForCurrent, manualAttempt]);

	const showingFormatted =
		preferredView === "formatted" &&
		formatState.status === "ready" &&
		formatState.requestKey === requestKey;
	const displayCode = showingFormatted ? formatState.formatted : props.code;
	const formatStatusLabel =
		preferredView === "formatted" &&
		formatState.status !== "idle" &&
		formatState.requestKey === requestKey
			? formatState.status === "loading"
				? "Formatting…"
				: formatState.status === "failed"
					? "Formatting unavailable"
					: undefined
			: undefined;

	const [highlighted, setHighlighted] = useState<HighlightResult>(() =>
		plainMessageCode(displayCode),
	);
	const containerRef = useRef<HTMLDivElement>(null);
	const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
	const fullscreenCloseRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (props.highlightLine === undefined) return;
		const target = containerRef.current?.querySelector<HTMLElement>(
			`[data-line-number="${props.highlightLine}"]`,
		);
		target?.scrollIntoView?.({ block: "center" });
	}, [highlighted, props.highlightLine]);

	useEffect(() => {
		let active = true;
		const plain = plainMessageCode(displayCode);
		setHighlighted(plain);
		if (props.incomplete)
			return () => {
				active = false;
			};
		const immediate = highlightMessageCode(
			displayCode.replace(/\n+$/, ""),
			props.language,
			(result) => {
				if (active) setHighlighted(result);
			},
		);
		if (immediate) setHighlighted(immediate);
		return () => {
			active = false;
		};
	}, [displayCode, props.incomplete, props.language]);

	useEffect(() => {
		if (!expanded) return;
		const previousOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		const focusFrame = window.requestAnimationFrame(() =>
			fullscreenCloseRef.current?.focus(),
		);
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setExpanded(false);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			window.cancelAnimationFrame(focusFrame);
			document.removeEventListener("keydown", onKeyDown);
			document.body.style.overflow = previousOverflow;
			fullscreenButtonRef.current?.focus();
		};
	}, [expanded]);

	const toggleWrap = () => setWrapLines((value) => !value);
	const formatToggle = formattingEligible ? (
		<span className="code-format-toggle" role="group" aria-label="Code display view">
			<button
				type="button"
				className={`code-format-option${preferredView === "formatted" ? " active" : ""}`}
				aria-pressed={preferredView === "formatted"}
				onClick={() =>
					setManualView((current) => ({
						requestKey,
						view: "formatted",
						attempt: current?.requestKey === requestKey ? current.attempt + 1 : 1,
					}))
				}
			>
				Formatted
			</button>
			<button
				type="button"
				className={`code-format-option${preferredView === "original" ? " active" : ""}`}
				aria-pressed={preferredView === "original"}
				onClick={() =>
					setManualView((current) => ({
						requestKey,
						view: "original",
						attempt: current?.requestKey === requestKey ? current.attempt : 0,
					}))
				}
			>
				Original
			</button>
		</span>
	) : null;
	// Copy always copies the exact original source (props.code), never the display-formatted view.
	const copyButton = (
		<CodeBlockCopyButton
			code={props.code}
			title={showingFormatted ? "Copy original code" : props.sourceTruncated ? "Copy preview" : "Copy Code"}
			aria-label={showingFormatted ? "Copy original code" : props.sourceTruncated ? "Copy preview" : "Copy Code"}
		/>
	);
	const actions = (
		<>
			{formatStatusLabel ? <span className="code-format-status">{formatStatusLabel}</span> : null}
			{formatToggle}
			{copyButton}
			<button
				type="button"
				className="code-block-action"
				aria-label={wrapLines ? "Use horizontal scrolling" : "Wrap code lines"}
				aria-pressed={wrapLines}
				disabled={props.isAnimating}
				onClick={toggleWrap}
			>
				<WrapText size={14} />
			</button>
			<button
				type="button"
				className="code-block-action"
				ref={fullscreenButtonRef}
				aria-label="Open code fullscreen"
				disabled={props.isAnimating}
				onClick={() => setExpanded(true)}
			>
				<Maximize2 size={14} />
			</button>
		</>
	);

	return (
		<div
			ref={containerRef}
			className={`message-content source-code-viewer source-code-viewer-light${wrapLines ? " code-block-wrap" : ""}${props.className ? ` ${props.className}` : ""}`}
			data-source-code-theme="light"
			data-code-display-view={showingFormatted ? "formatted" : "original"}
		>
			<SourceCodeBlock
				code={displayCode}
				language={props.language}
				result={highlighted}
				startLine={showingFormatted ? undefined : props.startLine}
				highlightLine={showingFormatted ? undefined : props.highlightLine}
				incomplete={props.incomplete}
			>
				{actions}
			</SourceCodeBlock>
			{expanded && typeof document !== "undefined"
				? createPortal(
						<div className="code-fullscreen-backdrop">
							<section
								aria-label={`${props.language || "Plain text"} code`}
								aria-modal="true"
								className={`code-fullscreen-dialog message-content source-code-viewer source-code-viewer-light${wrapLines ? " code-block-wrap" : ""}`}
								data-source-code-theme="light"
								data-code-display-view={showingFormatted ? "formatted" : "original"}
								role="dialog"
							>
								<SourceCodeBlock
									code={displayCode}
									language={props.language}
									result={highlighted}
									startLine={showingFormatted ? undefined : props.startLine}
									highlightLine={showingFormatted ? undefined : props.highlightLine}
								>
									{formatStatusLabel ? <span className="code-format-status">{formatStatusLabel}</span> : null}
									{formatToggle}
									{copyButton}
									<button
										type="button"
										className="code-block-action"
										aria-label={
											wrapLines ? "Use horizontal scrolling" : "Wrap code lines"
										}
										aria-pressed={wrapLines}
										onClick={toggleWrap}
									>
										<WrapText size={14} />
									</button>
									<button
										type="button"
										className="code-block-action"
										ref={fullscreenCloseRef}
										aria-label="Exit code fullscreen"
										onClick={() => setExpanded(false)}
									>
										<Minimize2 size={14} />
									</button>
								</SourceCodeBlock>
							</section>
						</div>,
						document.body,
					)
				: null}
		</div>
	);
}

function SourceCodeBlock(props: {
	children: React.ReactNode;
	code: string;
	language: string;
	result: HighlightResult;
	startLine?: number;
	highlightLine?: number;
	incomplete?: boolean;
}) {
	const firstLine = props.startLine ?? 1;
	return (
		<div
			data-incomplete={props.incomplete || undefined}
			data-language={props.language}
			data-streamdown="code-block"
		>
			<div data-language={props.language} data-streamdown="code-block-header">
				<span>{props.language || "text"}</span>
			</div>
			<div data-streamdown="code-block-actions">{props.children}</div>
			<div data-language={props.language} data-streamdown="code-block-body">
				<pre style={captainTokenStyle(props.result)}>
					<code
						style={
							props.startLine
								? { counterReset: `line ${props.startLine - 1}` }
								: undefined
						}
					>
						{props.result.tokens.map((line, lineIndex) => {
							const lineNumber = firstLine + lineIndex;
							return (
								<span
									key={lineIndex}
									data-line-number={lineNumber}
									data-highlighted={lineNumber === props.highlightLine ? "true" : undefined}
								>
									{line.length === 0 ||
									(line.length === 1 && line[0]?.content === "")
										? "\n"
										: line.map((token, tokenIndex) => (
												<span
													key={tokenIndex}
													style={tokenStyle(token)}
													{...token.htmlAttrs}
												>
													{token.content}
												</span>
											))}
									{lineIndex < props.result.tokens.length - 1 ? "\n" : null}
								</span>
							);
						})}
					</code>
				</pre>
			</div>
		</div>
	);
}

function captainTokenStyle(result: HighlightResult): React.CSSProperties {
	const background = lightThemeValue(result.bg, "--shiki-dark-bg");
	const foreground = lightThemeValue(result.fg, "--shiki-dark");
	return {
		...(background ? { "--sdm-bg": background } : {}),
		...(foreground ? { "--sdm-fg": foreground } : {}),
	} as React.CSSProperties;
}

function tokenStyle(
	token: HighlightResult["tokens"][number][number],
): React.CSSProperties {
	const htmlStyle = {
		...token.htmlStyle,
	} as React.CSSProperties & Record<string, string | number | undefined>;
	const lightColor = token.color ?? htmlStyle.color;
	const lightBackground = token.bgColor ?? htmlStyle.backgroundColor;
	delete htmlStyle.color;
	delete htmlStyle.backgroundColor;
	delete htmlStyle["--shiki-dark"];
	delete htmlStyle["--shiki-dark-bg"];
	return {
		...htmlStyle,
		...(lightColor ? { "--sdm-c": lightColor } : {}),
		...(lightBackground ? { "--sdm-tbg": lightBackground } : {}),
	} as React.CSSProperties;
}

function lightThemeValue(
	value: string | undefined,
	darkProperty: "--shiki-dark" | "--shiki-dark-bg",
): string | undefined {
	if (!value) return undefined;
	const marker = `;${darkProperty}:`;
	const markerIndex = value.indexOf(marker);
	return markerIndex < 0 ? value : value.slice(0, markerIndex);
}
