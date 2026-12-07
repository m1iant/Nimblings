import type { GraphCanvasDTO, GraphVisualNodeDTO } from "../../graphCanvas";
import { graphNodeTeammateId } from "../../graphCanvas/nodePresentation";
import { edgeArrowColor, GRAPH_EDGE_COLORS, graphEdgePaletteRole } from "./graphEdgeVisual";
import { nodeKindColor } from "./nodeKindVisual";
import { displayNodeKind } from "./graphLabels";
import { visibleRegions } from "./graphRegions";

/**
 * The Graph as one standalone SVG file: the same layout, loop and parallel
 * boxes, curves and cards as the canvas, drawn from the layout the server
 * computed. Text is wrapped with the caller's measurement, and Teammate
 * portraits are embedded so the file shows the same anywhere.
 */
export type GraphSvgOptions = {
	/** Width in pixels of `text` drawn at `fontSize` in the export font. */
	measure: (text: string, fontSize: number, fontWeight: number) => number;
	/** A data: URL of the portrait for a Teammate-bound AINode, or nothing. */
	avatarHref?: (teammateId: string) => string | undefined;
};

const FONT = `-apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Helvetica Neue", sans-serif`;

/** The canvas's type glyphs (lucide icons, 24-unit grid) drawn as strokes in the type hue. */
const KIND_GLYPH: Record<string, string> = {
	AINode: "M12 8V4H8 M4 10a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z M2 14h2 M20 14h2 M15 13v2 M9 13v2",
	TypeScriptNode: "M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5a2 2 0 0 0 2 2h1 M16 21h1a2 2 0 0 0 2-2v-5a2 2 0 0 1 2-2 2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1",
	ShellNode: "M4 17l6-6-6-6 M12 19h8",
	ToolNode: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z",
	StartNode: "M6 4l14 8-14 8z",
	EndNode: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z M4 22v-7",
	DecisionNode: "M6 3a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M18 3a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M6 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M6 9v6 M18 9a9 9 0 0 1-9 9",
	InputNode: "M3 6h18v12H3z M7 10h.01 M11 10h.01 M15 10h.01 M8 14h8",
	OutputNode: "M12 3l9 5v8l-9 5-9-5V8z M8 12l3 3 5-6",
};

export function graphSvg(graph: Pick<GraphCanvasDTO, "nodes" | "edges" | "regions" | "layout">, options: GraphSvgOptions): string {
	const parts: string[] = [];
	const front: string[] = [];
	const wrap = (text: string, width: number, size: number, weight: number, max: number) => wrapText(text, width, max, (part) => options.measure(part, size, weight));
	const regionBoxes = new Map((graph.layout.regions ?? []).map((box) => [box.region_id, box]));
	// A branch filled by one loop is one frame, as on the canvas (graph-regions.tsx).
	const regions = visibleRegions(graph.regions ?? [], regionBoxes);

	// Structure frames: neutral lines, loops cool and parallel sections warm, both translucent; a
	// nested frame lays a light wash first so the two tints do not mix to grey (graph-canvas.css).
	for (const { region, box, loop } of regions) {
		const wash = `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="12" fill="#fbfcfd" fill-opacity="0.86"/>`;
		const frame = region.kind === "loop" || loop
			? `fill="rgba(61,116,196,${region.depth % 2 ? 0.09 : 0.06})" stroke="#93a2b6" stroke-width="1.5" stroke-dasharray="1.5 3" stroke-linecap="round"`
			: region.kind === "parallel"
				? `fill="rgba(232,144,31,0.10)" stroke="#d2b48c" stroke-width="1.5" stroke-dasharray="6 4"`
				: `fill="rgba(251,252,253,0.78)" stroke="#cbd3de" stroke-width="1" stroke-dasharray="5 4"`;
		if (region.depth > 0 && (region.kind !== "branch" || loop)) parts.push(wash);
		parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="12" ${frame}/>`);
	}

	const markers = new Set<string>();
	const routes = new Map((graph.layout.edges ?? []).map((edge) => [edge.edge_id, edge]));
	const placed = new Map(graph.layout.nodes.map((node) => [node.graph_node_id, node]));
	for (const edge of graph.edges) {
		const route = routes.get(edge.edge_id);
		const path = route?.spline && route.spline.length >= 4 ? splinePath(route.spline, route.arrow_tip) : straightPath(placed.get(edge.from_node_id), placed.get(edge.to_node_id));
		if (!path) continue;
		const role = graphEdgePaletteRole(edge);
		// The arrowhead has the destination's type hue; a loop's return stays blue.
		const target = graph.nodes.find((node) => node.graph_node_id === edge.to_node_id);
		const arrow = edgeArrowColor(edge, target?.node_kind);
		markers.add(arrow);
		parts.push(`<path d="${path}" fill="none" stroke="${GRAPH_EDGE_COLORS[role]}" stroke-width="1.7"${role === "back" ? ` stroke-dasharray="6 5"` : ""} marker-end="url(#graph-svg-${arrow.slice(1)})"/>`);
		const at = route?.label_point;
		if (edge.label && at) {
			const width = options.measure(edge.label, 12, 500) + 12;
			const [fill, line, text] = role === "back" ? ["#eef6ff", "#a5cdf3", "#1864ab"] : ["#ffffff", "#dde3ea", "#334155"];
			front.push(`<rect x="${at.x - width / 2}" y="${at.y - 10}" width="${width}" height="20" rx="5" fill="${fill}" stroke="${line}"/>`);
			front.push(`<text x="${at.x}" y="${at.y + 4}" text-anchor="middle" font-size="12" font-weight="500" fill="${text}">${escapeXml(edge.label)}</text>`);
		}
	}

	for (const node of graph.nodes) {
		const box = placed.get(node.graph_node_id);
		if (box) parts.push(nodeSvg(node, box, wrap, options));
	}

	// Region titles and edge labels go last so no edge covers them.
	for (const { region, box, loop } of regions) {
		const label = region.kind === "loop" ? `↻ ${region.title}` : region.kind === "parallel" ? `∥ ${region.title}` : loop ? `${region.title}  ↻ ${loop.title}` : region.title;
		const titleText = region.kind === "loop" ? "#3f5f8c" : region.kind === "parallel" ? "#8a5a1c" : "#5f6b7d";
		const size = 12.5;
		const weight = 600;
		const width = Math.min(options.measure(label, size, weight) + 14, Math.max(40, box.width - 20));
		const x = box.x + (region.kind === "branch" ? 8 : 10);
		const y = box.y + (region.kind === "branch" ? 3 : 4);
		parts.push(`<rect x="${x}" y="${y}" width="${width}" height="19" rx="5" fill="rgba(255,255,255,0.92)"/>`);
		parts.push(`<text x="${x + 7}" y="${y + 14}" font-size="${size}" font-weight="${weight}"${region.unnamed ? ` font-style="italic"` : ""} fill="${titleText}">${escapeXml(label)}</text>`);
	}
	parts.push(...front);

	const boxes = [...graph.layout.nodes, ...regions.map(({ box }) => box)];
	const pad = 30;
	const minX = Math.min(0, ...boxes.map((box) => box.x)) - pad;
	const minY = Math.min(0, ...boxes.map((box) => box.y)) - pad;
	const width = Math.max(0, ...boxes.map((box) => box.x + box.width)) - minX + pad;
	const height = Math.max(0, ...boxes.map((box) => box.y + box.height)) - minY + pad;
	return [
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${width} ${height}" width="${Math.round(width)}" height="${Math.round(height)}" font-family='${FONT}'>`,
		`<defs>`,
		...[...markers].map((color) =>
			`<marker id="graph-svg-${color.slice(1)}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${color}"/></marker>`),
		`</defs>`,
		`<rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="#fafbfd"/>`,
		...parts,
		`</svg>`,
		"",
	].join("\n");
}

type Box = { x: number; y: number; width: number; height: number };
type Wrap = (text: string, width: number, size: number, weight: number, max: number) => string[];

/** A card as the canvas draws it: a tinted type icon, the type in small grey text above a title of up to two lines, the Teammate's portrait between them. */
function nodeSvg(node: GraphVisualNodeDTO, box: Box, wrap: Wrap, options: GraphSvgOptions): string {
	const { x, y, width: w, height: h } = box;
	const color = nodeKindColor(node.node_kind);
	const title = node.label || node.graph_node_id;
	const out: string[] = [`<g data-node-id="${escapeXml(node.graph_node_id)}">`];
	const outline = `fill="#ffffff" stroke="#cfd7e2" stroke-width="1.5"`;
	if (node.shape === "diamond") out.push(`<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" ${outline}/>`);
	else if (node.shape === "input" || node.shape === "output") {
		const skew = h * Math.tan((12 * Math.PI) / 180);
		out.push(`<polygon points="${x + skew},${y} ${x + w},${y} ${x + w - skew},${y + h} ${x},${y + h}" ${outline}/>`);
	} else out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${node.shape === "rounded" ? h / 2 : 10}" ${outline}/>`);
	const diamond = node.shape === "diamond";
	const iconSize = diamond ? 20 : 24;
	const contentWidth = diamond ? w * 0.62 : w - (node.shape === "rounded" ? 32 : node.shape === "input" || node.shape === "output" ? 36 : 20);
	let left = diamond ? x + (w - contentWidth) / 2 : x + (node.shape === "rounded" ? 16 : node.shape === "input" || node.shape === "output" ? 18 : 10);
	const iconTop = y + (h - iconSize) / 2;
	out.push(`<rect x="${left}" y="${iconTop}" width="${iconSize}" height="${iconSize}" rx="${diamond ? 5 : 6}" fill="${color}" fill-opacity="0.14"/>`);
	const glyph = KIND_GLYPH[node.node_kind];
	if (glyph) out.push(`<path d="${glyph}" transform="translate(${left + iconSize * 0.2} ${iconTop + iconSize * 0.2}) scale(${(iconSize * 0.6) / 24})" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`);
	left += iconSize + 8;
	const teammateId = graphNodeTeammateId(node);
	const avatar = teammateId ? options.avatarHref?.(teammateId) : undefined;
	// Like the canvas card (graph-canvas.css), leave room for a bound Teammate whether or not its icon loads.
	if (teammateId) {
		if (avatar) out.push(`<image href="${avatar}" x="${left}" y="${y + (h - 22) / 2}" width="22" height="22"/>`);
		left += 22 + 7;
	}
	const textWidth = Math.max(20, (diamond ? x + (w + contentWidth) / 2 : x + w - 12) - left);
	const titleSize = diamond ? 11 : node.shape === "rounded" ? 12 : 13;
	const showKind = node.node_kind !== "DecisionNode";
	const titleLines = wrap(title, textWidth, titleSize, 600, 2);
	const block = (showKind ? 13 : 0) + titleLines.length * titleSize * 1.25;
	let top = y + (h - block) / 2;
	if (showKind) {
		out.push(`<text x="${left}" y="${top + 10}" font-size="10" font-weight="500" fill="#8a94a3">${escapeXml(displayNodeKind(node.node_kind))}</text>`);
		top += 13;
	}
	titleLines.forEach((line, at) => out.push(`<text x="${left}" y="${top + titleSize + at * titleSize * 1.25 - 2}" font-size="${titleSize}" font-weight="600" fill="#1f2937">${escapeXml(line)}</text>`));
	const ports = new Set((node.guards ?? []).map((guard) => guard.port));
	const pill = (label: string, py: number) => {
		const width = options.measure(label, 10, 600) + 12;
		return `<rect x="${x + 12}" y="${py}" width="${width}" height="15" rx="7.5" fill="#ffffff" stroke="#cdd6e2"/><text x="${x + 18}" y="${py + 11}" font-size="10" font-weight="600" fill="#5a6576">${label}</text>`;
	};
	if (ports.has("in")) out.push(pill("In guard", y - 8));
	if (ports.has("out")) out.push(pill("Out guard", y + h - 7));
	out.push("</g>");
	return out.join("");
}

function splinePath(spline: readonly { x: number; y: number }[], tip: { x: number; y: number } | undefined): string {
	const [first, ...rest] = spline;
	let path = `M${first!.x},${first!.y}`;
	for (let at = 0; at + 2 < rest.length; at += 3) {
		path += ` C${rest[at]!.x},${rest[at]!.y} ${rest[at + 1]!.x},${rest[at + 1]!.y} ${rest[at + 2]!.x},${rest[at + 2]!.y}`;
	}
	return tip ? `${path} L${tip.x},${tip.y}` : path;
}

/** The fallback layout has no routes: bottom of the source to top of the target. */
function straightPath(from: Box | undefined, to: Box | undefined): string | undefined {
	if (!from || !to) return undefined;
	return `M${from.x + from.width / 2},${from.y + from.height} L${to.x + to.width / 2},${to.y}`;
}

/** At most `max` lines no wider than `width`; Latin words stay whole, CJK breaks anywhere; a cut last line ends with …. */
export function wrapText(text: string, width: number, max: number, measure: (text: string) => number): string[] {
	const tokens = text.match(/[\p{Script=Latin}\d_.,:;!?'"()/-]+|\s+|./gu) ?? [];
	const lines: string[] = [];
	let line = "";
	for (const token of tokens) {
		if (!line.trim() || measure(line + token) <= width) {
			line += token;
			continue;
		}
		lines.push(line.trimEnd());
		line = /^\s+$/.test(token) ? "" : token;
	}
	if (line.trim()) lines.push(line.trimEnd());
	if (lines.length <= max && lines.every((part) => measure(part) <= width)) return lines;
	const kept = lines.slice(0, max);
	let last = kept[kept.length - 1] ?? "";
	while (last && measure(`${last}…`) > width) last = [...last].slice(0, -1).join("");
	kept[kept.length - 1] = `${last.trimEnd()}…`;
	return kept;
}

function escapeXml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Draws the Graph as SVG in the browser and saves it as `fileName`. */
export async function downloadGraphSvg(
	graph: Pick<GraphCanvasDTO, "nodes" | "edges" | "regions" | "layout">,
	fileName: string,
	avatarSource: (teammateId: string) => string,
): Promise<void> {
	const context = document.createElement("canvas").getContext("2d");
	const measure = (text: string, fontSize: number, fontWeight: number) => {
		if (!context) return [...text].length * fontSize * 0.6;
		context.font = `${fontWeight} ${fontSize}px ${FONT}`;
		return context.measureText(text).width;
	};
	const teammateIds = new Set(
		graph.nodes.flatMap((node) => (node.node_kind === "AINode" ? node.scope_refs.flatMap((ref) => (ref.kind === "teammate" ? [ref.teammate_id] : [])) : [])),
	);
	const avatars = new Map<string, string>();
	await Promise.all(
		[...teammateIds].map(async (teammateId) => {
			// A portrait that cannot be read is left out; the card is drawn without it.
			const dataUrl = await readAsDataUrl(avatarSource(teammateId)).catch(() => undefined);
			if (dataUrl) avatars.set(teammateId, dataUrl);
		}),
	);
	const svg = graphSvg(graph, { measure, avatarHref: (teammateId) => avatars.get(teammateId) });
	const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = fileName;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 0);
}

async function readAsDataUrl(url: string): Promise<string> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const blob = await response.blob();
	return await new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}
