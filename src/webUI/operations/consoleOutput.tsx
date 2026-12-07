import Anser from "anser";
import { type CSSProperties, useMemo } from "react";

import { keepColorEscapesOnly } from "../../core";
import "./console-output.css";

type ConsoleSegment = { content: string; style?: CSSProperties };

/**
 * Shell output as a console shows it: stdout and stderr together in arrival
 * order, colored only by the command's own color codes. The text is parsed
 * into data and rendered as React text, never as HTML, Markdown or JSON.
 */
export function ConsoleOutput(props: {
	text: string;
	label?: string;
	testId?: string;
}) {
	const segments = useMemo(() => consoleSegments(props.text), [props.text]);
	return (
		<pre
			className="console-output"
			data-console-output=""
			data-testid={props.testId}
			aria-label={props.label ?? "Console output"}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: long output scrolls by keyboard.
			tabIndex={0}
		>
			{segments.map((segment, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: segments are a pure function of the text.
				<span key={index} style={segment.style}>
					{segment.content}
				</span>
			))}
		</pre>
	);
}

/** Splits console text into styled runs; exported so tests check exactly what is rendered. */
export function consoleSegments(text: string): ConsoleSegment[] {
	const entries = Anser.ansiToJson(overwriteCarriageReturns(keepColorEscapesOnly(text)), {
		json: true,
		remove_empty: true,
	});
	const segments: ConsoleSegment[] = [];
	for (const entry of entries) {
		const style = entryStyle(entry);
		const previous = segments.at(-1);
		if (previous && sameStyle(previous.style, style)) {
			previous.content += entry.content;
		} else {
			segments.push(style ? { content: entry.content, style } : { content: entry.content });
		}
	}
	return segments;
}

/**
 * A carriage return moves back to the start of the line, so a progress line
 * shows only its last state. Color codes written before it still apply.
 */
function overwriteCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const parts = line.split("\r");
			let last = parts.length - 1;
			while (last > 0 && parts[last] === "") last -= 1;
			const earlierColors = parts
				.slice(0, last)
				.flatMap((part) => part.match(/\u001b\[[0-9;:]*m/g) ?? [])
				.join("");
			return `${earlierColors}${parts[last]}`;
		})
		.join("\n");
}

/** Anser's 16 standard colors mapped to a console palette that reads on the dark background. */
const CONSOLE_PALETTE: Record<string, string> = {
	"0, 0, 0": "var(--console-black)",
	"187, 0, 0": "var(--console-red)",
	"0, 187, 0": "var(--console-green)",
	"187, 187, 0": "var(--console-yellow)",
	"0, 0, 187": "var(--console-blue)",
	"187, 0, 187": "var(--console-magenta)",
	"0, 187, 187": "var(--console-cyan)",
	"255,255,255": "var(--console-white)",
	"85, 85, 85": "var(--console-bright-black)",
	"255, 85, 85": "var(--console-bright-red)",
	"0, 255, 0": "var(--console-bright-green)",
	"255, 255, 85": "var(--console-bright-yellow)",
	"85, 85, 255": "var(--console-bright-blue)",
	"255, 85, 255": "var(--console-bright-magenta)",
	"85, 255, 255": "var(--console-bright-cyan)",
	"255, 255, 255": "var(--console-bright-white)",
};

function consoleColor(value: string | null | undefined): string | undefined {
	if (!value) return undefined;
	const named = CONSOLE_PALETTE[value];
	if (named) return named;
	return /^\d{1,3}, ?\d{1,3}, ?\d{1,3}$/.test(value) ? `rgb(${value})` : undefined;
}

function entryStyle(entry: Anser.AnserJsonEntry): CSSProperties | undefined {
	const decorations = new Set(entry.decorations ?? []);
	let color = consoleColor(entry.fg);
	let background = consoleColor(entry.bg);
	if (decorations.has("reverse")) {
		[color, background] = [background ?? "var(--console-background)", color ?? "var(--console-foreground)"];
	}
	const style: CSSProperties = {};
	if (color) style.color = color;
	if (background) style.backgroundColor = background;
	if (decorations.has("bold")) style.fontWeight = 700;
	if (decorations.has("dim")) style.opacity = 0.7;
	if (decorations.has("italic")) style.fontStyle = "italic";
	const lines = [
		decorations.has("underline") ? "underline" : undefined,
		decorations.has("strikethrough") ? "line-through" : undefined,
	].filter(Boolean);
	if (lines.length) style.textDecoration = lines.join(" ");
	if (decorations.has("hidden")) style.visibility = "hidden";
	return Object.keys(style).length ? style : undefined;
}

function sameStyle(left: CSSProperties | undefined, right: CSSProperties | undefined): boolean {
	return JSON.stringify(left ?? {}) === JSON.stringify(right ?? {});
}
