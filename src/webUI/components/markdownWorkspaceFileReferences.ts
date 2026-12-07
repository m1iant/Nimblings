


const WORKSPACE_FILE_REFERENCE_MAX_LENGTH = 1_024;
const WORKSPACE_FILE_LINE_REFERENCE = /^#L[1-9][0-9]*$/u;
const UNSAFE_WORKSPACE_PATH_SEGMENT = /[\\/:?#%]/u;
const WORKSPACE_FILE_EXTENSION = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

export function isBareWorkspaceFileReference(url: string): boolean {
	const value = url.trim();
	if (
		value.length === 0 ||
		value.length > WORKSPACE_FILE_REFERENCE_MAX_LENGTH
	) {
		return false;
	}

	const fragmentStart = value.indexOf("#");
	if (
		fragmentStart >= 0 &&
		!WORKSPACE_FILE_LINE_REFERENCE.test(value.slice(fragmentStart))
	) {
		return false;
	}
	const path = fragmentStart < 0 ? value : value.slice(0, fragmentStart);
	const segments = path.split("/");
	if (segments.some((segment) => segment.length === 0)) return false;

	const normalizedSegments: string[] = [];
	for (const segment of segments) {
		let normalized: string;
		try {
			normalized = decodeURIComponent(segment);
		} catch {
			return false;
		}
		if (
			normalized.length === 0 ||
			normalized === "." ||
			normalized === ".." ||
			UNSAFE_WORKSPACE_PATH_SEGMENT.test(normalized) ||
			hasAsciiControlCharacter(normalized)
		) {
			return false;
		}
		normalizedSegments.push(normalized);
	}

	const filename = normalizedSegments.at(-1);
	if (!filename) return false;
	const extensionSeparator = filename.lastIndexOf(".");
	if (extensionSeparator <= 0 || extensionSeparator === filename.length - 1) {
		return false;
	}
	return WORKSPACE_FILE_EXTENSION.test(filename.slice(extensionSeparator + 1));
}

function hasAsciiControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const codeUnit = value.charCodeAt(index);
		if (codeUnit <= 0x1f || codeUnit === 0x7f) return true;
	}
	return false;
}

/**
 * rehype-harden treats relative Workspace file paths as unknown schemes and
 * adds its blocked indicator. Keep strict normalized Workspace references
 * (including a positive #L line reference) readable but non-navigating;
 * unsafe paths and external links stay on
 * Streamdown's normal safety path.
 */
export function remarkWorkspaceFileReferences() {
	return (root: unknown) => {
		visitMarkdownNodes(root, (node) => {
			if (
				node.type !== "link" ||
				typeof node.url !== "string" ||
				!isBareWorkspaceFileReference(node.url)
			) {
				return;
			}
			const label = markdownNodeText(node).trim() || node.url;
			for (const key of Object.keys(node)) delete node[key];
			node.type = "inlineCode";
			node.value = label;
		});
	};
}

type MutableMarkdownNode = Record<string, unknown> & {
	type?: unknown;
	url?: unknown;
	value?: unknown;
	children?: unknown;
};

function visitMarkdownNodes(
	value: unknown,
	visit: (node: MutableMarkdownNode) => void,
): void {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const node = value as MutableMarkdownNode;
	visit(node);
	if (!Array.isArray(node.children)) return;
	for (const child of node.children) visitMarkdownNodes(child, visit);
}

function markdownNodeText(node: MutableMarkdownNode): string {
	if (typeof node.value === "string") return node.value;
	if (!Array.isArray(node.children)) return "";
	return node.children
		.map((child) => markdownNodeText(child as MutableMarkdownNode))
		.join("");
}
