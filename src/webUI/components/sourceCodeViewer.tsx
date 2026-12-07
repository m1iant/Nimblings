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

export function SourceCodeViewer(props: {
	code: string;
	language: string;
	startLine?: number;
	incomplete?: boolean;
	jsonIncomplete?: boolean;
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
	const [showSource, setShowSource] = useState(false);
	return <div className={`json-document-viewer${props.className ? ` ${props.className}` : ""}`}>
		<button type="button" className="text-button json-document-mode" onClick={() => setShowSource(value => !value)}>
			{showSource ? "View tree" : "View source"}
		</button>
		{showSource ? <CodeSourceViewer {...props} /> : <JsonTreeView value={props.value} />}
	</div>;
}

function CodeSourceViewer(props: Parameters<typeof SourceCodeViewer>[0]) {
	const [wrapLines, setWrapLines] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [highlighted, setHighlighted] = useState<HighlightResult>(() =>
		plainMessageCode(props.code),
	);
	const fullscreenButtonRef = useRef<HTMLButtonElement>(null);
	const fullscreenCloseRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		let active = true;
		const plain = plainMessageCode(props.code);
		setHighlighted(plain);
		if (props.incomplete)
			return () => {
				active = false;
			};
		const immediate = highlightMessageCode(
			props.code.replace(/\n+$/, ""),
			props.language,
			(result) => {
				if (active) setHighlighted(result);
			},
		);
		if (immediate) setHighlighted(immediate);
		return () => {
			active = false;
		};
	}, [props.code, props.incomplete, props.language]);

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
	const actions = (
		<>
			<CodeBlockCopyButton code={props.code} />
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
			className={`message-content source-code-viewer source-code-viewer-light${wrapLines ? " code-block-wrap" : ""}${props.className ? ` ${props.className}` : ""}`}
			data-source-code-theme="light"
		>
			<SourceCodeBlock
				code={props.code}
				language={props.language}
				result={highlighted}
				startLine={props.startLine}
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
								role="dialog"
							>
								<SourceCodeBlock
									code={props.code}
									language={props.language}
									result={highlighted}
									startLine={props.startLine}
								>
									<CodeBlockCopyButton code={props.code} />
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
	incomplete?: boolean;
}) {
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
						{props.result.tokens.map((line, lineIndex) => (
							<span key={lineIndex}>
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
						))}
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
