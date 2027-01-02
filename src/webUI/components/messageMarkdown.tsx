import "marked"; // keeps module and stylesheet load order (file split)
import { type ComponentProps, createContext, isValidElement, type ReactNode, useContext, useMemo, useState } from "react";








import { Block, type BlockProps, type Components, defaultRehypePlugins, defaultRemarkPlugins, Streamdown, StreamdownContext, useIsCodeFenceIncomplete } from "streamdown";











import { messageCodeHighlighter } from "./messageCodeHighlighter";
import { SourceCodeViewer } from "./sourceCodeViewer";
import { type HeadingTracker, EMPTY_HEADING_STACK, rehypeHeadingDepth, createHeadingTracker } from "./markdownHeadingDepth";
import { remarkWorkspaceFileReferences } from "./markdownWorkspaceFileReferences";


const LANGUAGE_CLASS = /language-([^\s]+)/;
const START_LINE_META = /startLine=(\d+)/;
type MarkdownCodeProps = ComponentProps<"code"> & {
	node?: unknown;
	"data-block"?: unknown;
	"data-heading-depth"?: unknown;
};

function MarkdownCode({
	children,
	className,
	node,
	"data-block": dataBlock,
	"data-heading-depth": headingDepth,
	...rest
}: MarkdownCodeProps) {
	if (dataBlock === undefined) {
		return (
			<code className={className} data-streamdown="inline-code" {...rest}>
				{children}
			</code>
		);
	}

	const language = className?.match(LANGUAGE_CLASS)?.[1] ?? "";
	const properties = (
		node as { properties?: Record<string, unknown> } | undefined
	)?.properties;
	const meta =
		typeof properties?.metastring === "string"
			? properties.metastring
			: undefined;
	const startLineText = meta?.match(START_LINE_META)?.[1];
	const startLine = startLineText
		? Number.parseInt(startLineText, 10)
		: undefined;

	return (
		<MarkdownBlockCode
			code={markdownCodeText(children)}
			language={language}
			startLine={startLine && startLine >= 1 ? startLine : undefined}
			headingDepth={typeof headingDepth === "string" ? headingDepth : undefined}
		/>
	);
}

function MarkdownBlockCode(props: {
	code: string;
	language: string;
	startLine?: number;
	headingDepth?: string;
}) {
	const isIncomplete = useIsCodeFenceIncomplete();
	const { isAnimating } = useContext(StreamdownContext);

	return (
		<SourceCodeViewer
			code={props.code}
			language={props.language}
			incomplete={isIncomplete}
			isAnimating={isAnimating}
			startLine={props.startLine}
			className={props.headingDepth ? `message-heading-depth-${props.headingDepth}` : undefined}
		/>
	);
}

function markdownCodeText(children: ReactNode): string {
	if (typeof children === "string") return children;
	if (
		isValidElement<{ children?: unknown }>(children) &&
		typeof children.props.children === "string"
	) {
		return children.props.children;
	}
	return "";
}

function MarkdownImage({
	node: ignoredNode,
	alt = "",
	decoding,
	loading,
	...props
}: ComponentProps<"img"> & { node?: unknown }) {
	return (
		<img
			{...props}
			alt={alt}
			data-streamdown="image"
			decoding={decoding ?? "async"}
			loading={loading ?? "lazy"}
		/>
	);
}

function MarkdownLink({
	node: ignoredNode,
	href,
	target,
	rel,
	...props
}: ComponentProps<"a"> & { node?: unknown }) {
	const isFilesRoute = typeof href === "string" && href.startsWith("/ui?files=1");
	return (
		<a
			{...props}
			href={href}
			data-streamdown="link"
			target={isFilesRoute ? undefined : (target ?? "_blank")}
			rel={isFilesRoute ? undefined : (rel ?? "noopener noreferrer")}
		/>
	);
}

const messageMarkdownComponents = {
	a: MarkdownLink,
	code: MarkdownCode,
	img: MarkdownImage,
} satisfies Components;

const messageMarkdownPlugins = { code: messageCodeHighlighter } as const;
const messageMarkdownControls = {
	code: false,
	table: false,
	mermaid: false,
} as const;
const messageMarkdownLinkSafety = { enabled: false } as const;
const messageMarkdownRemend = { linkMode: "text-only" } as const;

const HeadingTrackerContext = createContext<HeadingTracker | null>(null);

function HeadingDepthBlock(props: BlockProps) {
	const tracker = useContext(HeadingTrackerContext);
	const startKey = (tracker?.startOf(props.index) ?? EMPTY_HEADING_STACK).join(",");
	const baseRehypePlugins = props.rehypePlugins;
	const rehypePlugins = useMemo(() => {
		const start = startKey ? startKey.split(",").map(Number) : EMPTY_HEADING_STACK;
		return [[rehypeHeadingDepth, { start }], ...(baseRehypePlugins ?? [])] as BlockProps["rehypePlugins"];
	}, [baseRehypePlugins, startKey]);
	return <Block {...props} rehypePlugins={rehypePlugins} />;
}

const defaultRemarkPluginList = Object.values(defaultRemarkPlugins);
const messageRemarkPlugins = [...defaultRemarkPluginList, remarkWorkspaceFileReferences];
type Pluggable = NonNullable<BlockProps["rehypePlugins"]>[number];
type SanitizeSchema = { attributes?: Record<string, unknown[]> };

/** Streamdown's sanitizer, also keeping the section depth (1–3) on any element. */
function sanitizeKeepingHeadingDepth(plugin: Pluggable): Pluggable {
	if (!Array.isArray(plugin)) return plugin;
	const [sanitize, schema] = plugin as [unknown, SanitizeSchema | undefined];
	const attributes = schema?.attributes ?? {};
	return [sanitize, {
		...schema,
		attributes: {
			...attributes,
			"*": [...(attributes["*"] ?? []), ["dataHeadingDepth", "1", "2", "3"]],
		},
	}] as Pluggable;
}

const messageRehypePlugins = Object.entries(defaultRehypePlugins).map(([name, plugin]) =>
	name === "sanitize" ? sanitizeKeepingHeadingDepth(plugin) : plugin);
const staticMessageRehypePlugins = [rehypeHeadingDepth, ...messageRehypePlugins];

export function MessageContent(props: {
	text: string;
	streaming?: boolean;
	baseDir?: string;
	explorer?: boolean;
	resolveWorkspaceReferences?: boolean;
}) {
	const [tracker] = useState(createHeadingTracker);
	const streaming = props.streaming === true;
	const baseDir = props.baseDir;
	const explorer = props.explorer === true;
	const resolveWorkspaceReferences = props.resolveWorkspaceReferences !== false;
	const remarkPlugins = useMemo(
		() =>
			!resolveWorkspaceReferences
				? defaultRemarkPluginList
				: baseDir || explorer
					? [
							...defaultRemarkPluginList,
							[remarkWorkspaceFileReferences, { ...(baseDir ? { baseDir } : {}), ...(explorer ? { explorer: true } : {}) }] as NonNullable<
								BlockProps["remarkPlugins"]
							>[number],
						]
					: messageRemarkPlugins,
		[baseDir, explorer, resolveWorkspaceReferences],
	);
	return (
		<div className="message-content">
			<HeadingTrackerContext.Provider value={tracker}>
				<Streamdown
					BlockComponent={HeadingDepthBlock}
					className="message-markdown"
					components={messageMarkdownComponents}
					controls={messageMarkdownControls}
					dir="auto"
					isAnimating={streaming}
					lineNumbers={false}
					linkSafety={messageMarkdownLinkSafety}
					mode={streaming ? "streaming" : "static"}
					tableMaxHeight="none"
					parseMarkdownIntoBlocksFn={tracker.parse}
					plugins={messageMarkdownPlugins}
					rehypePlugins={streaming ? messageRehypePlugins : staticMessageRehypePlugins}
					remarkPlugins={remarkPlugins}
					remend={messageMarkdownRemend}
				>
					{props.text}
				</Streamdown>
			</HeadingTrackerContext.Provider>
		</div>
	);
}
