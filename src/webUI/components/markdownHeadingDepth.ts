import { Lexer } from "marked";
import { parseMarkdownIntoBlocks } from "streamdown";


/**
 * Headings open nested sections: a heading closes every open heading of its
 * level or deeper, so a skipped level (# then ###) nests one step, not two.
 * Only the first three steps indent; deeper sections share the third.
 */
const MAX_HEADING_INDENT_DEPTH = 3;
type HeadingStack = readonly number[];
export const EMPTY_HEADING_STACK: HeadingStack = [];

export function openHeading(stack: HeadingStack, level: number): HeadingStack {
	const kept = stack.filter((open) => open < level);
	return [...kept, level];
}

function indentDepth(stack: HeadingStack): number {
	return Math.min(stack.length, MAX_HEADING_INDENT_DEPTH);
}

const HEADING_TAG = /^h([1-6])$/;

type HastElement = {
	type: "element";
	tagName: string;
	properties?: Record<string, unknown>;
	children?: unknown[];
};

function isHastElement(value: unknown): value is HastElement {
	return Boolean(value) && typeof value === "object"
		&& (value as { type?: unknown }).type === "element"
		&& typeof (value as { tagName?: unknown }).tagName === "string";
}

/**
 * Marks every top-level block with the section depth it belongs to
 * (`data-heading-depth`, omitted at depth 0); a heading carries the depth of
 * the section it opens in. A fenced code block carries it on its `code`
 * element, the one Streamdown hands to the code renderer. `start` is the
 * stack left open by earlier streaming blocks.
 *
 * It runs first, before raw HTML is parsed, so only Markdown headings (ATX
 * and Setext) open sections and raw HTML blocks stay unmarked: the same
 * headings `blockHeadingLevels` finds between streaming blocks, so a reply
 * keeps its indentation when streaming ends.
 */
export function rehypeHeadingDepth(options?: { start?: HeadingStack }) {
	return (root: unknown) => {
		if (!root || typeof root !== "object") return;
		const children = (root as { children?: unknown }).children;
		if (!Array.isArray(children)) return;
		let stack = options?.start ?? EMPTY_HEADING_STACK;
		for (const node of children) {
			if (!isHastElement(node)) continue;
			const heading = HEADING_TAG.exec(node.tagName);
			let depth: number;
			if (heading) {
				const level = Number(heading[1]);
				depth = indentDepth(stack.filter((open) => open < level));
				stack = openHeading(stack, level);
			} else {
				depth = indentDepth(stack);
			}
			if (depth === 0) continue;
			const target = node.tagName === "pre"
				? node.children?.find((child): child is HastElement => isHastElement(child) && child.tagName === "code") ?? node
				: node;
			target.properties = { ...target.properties, dataHeadingDepth: String(depth) };
		}
	};
}

/** Levels of the top-level Markdown headings in one Streamdown block, in order. */
export function blockHeadingLevels(block: string): readonly number[] {
	return Lexer.lex(block, { gfm: true }).flatMap((token) =>
		token.type === "heading" && typeof token.depth === "number" ? [token.depth] : [],
	);
}

/**
 * Streaming Streamdown parses each block on its own, so a block cannot see
 * the headings above it. Splitting through this tracker records where every
 * block starts; the block wrapper hands that stack to `rehypeHeadingDepth`.
 * Each message keeps its own blocks: while it streams only the changed tail
 * is lexed again, and a finished message (static mode) is never split here.
 */
export type HeadingTracker = {
	parse: (markdown: string) => string[];
	startOf: (index: number) => HeadingStack;
};

export function createHeadingTracker(
	levelsOf: (block: string) => readonly number[] = blockHeadingLevels,
): HeadingTracker {
	let blocks: string[] = [];
	let levels: (readonly number[])[] = [];
	let starts: HeadingStack[] = [];
	return {
		parse(markdown) {
			const next = parseMarkdownIntoBlocks(markdown);
			let same = 0;
			while (same < next.length && same < blocks.length && next[same] === blocks[same]) same += 1;
			const nextLevels = levels.slice(0, same);
			const nextStarts = starts.slice(0, same);
			let stack = same === 0 ? EMPTY_HEADING_STACK : closeBlock(nextStarts[same - 1] ?? EMPTY_HEADING_STACK, nextLevels[same - 1] ?? []);
			for (let index = same; index < next.length; index += 1) {
				const blockLevels = levelsOf(next[index] ?? "");
				nextStarts.push(stack);
				nextLevels.push(blockLevels);
				stack = closeBlock(stack, blockLevels);
			}
			blocks = next;
			levels = nextLevels;
			starts = nextStarts;
			return next;
		},
		startOf: (index) => starts[index] ?? EMPTY_HEADING_STACK,
	};
}

function closeBlock(start: HeadingStack, levels: readonly number[]): HeadingStack {
	let stack = start;
	for (const level of levels) stack = openHeading(stack, level);
	return stack;
}
