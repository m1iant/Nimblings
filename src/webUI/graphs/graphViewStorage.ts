import type { Viewport } from "@xyflow/react";
import type { GraphSelection } from "./graphFocus";

export type GraphViewState = {
	positions?: Record<string, { x: number; y: number }>;
	viewport?: Viewport;
	selection?: GraphSelection | null;
};

export function graphViewStorageKey(sessionId: string, graphId: string): string {
	return `nimblings.graphView:${sessionId}:${graphId}`;
}

const FOLLOW_RUNNING_STORAGE_KEY = "nimblings.graphFocusRunning";

export function readFollowRunning(): boolean {
	try {
		return localStorage.getItem(FOLLOW_RUNNING_STORAGE_KEY) === "true";
	} catch {
		return false;
	}
}

export function storeFollowRunning(on: boolean) {
	try {
		localStorage.setItem(FOLLOW_RUNNING_STORAGE_KEY, String(on));
	} catch {
		// Focus is a browser-local convenience.
	}
}

export function readGraphViewState(storageKey: string): GraphViewState {
	try {
		const raw = sessionStorage.getItem(storageKey);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const positions = Object.fromEntries(
			Object.entries(
				parsed.positions && typeof parsed.positions === "object"
					? parsed.positions
					: {},
			).flatMap(([id, value]) => {
				if (!value || typeof value !== "object" || Array.isArray(value))
					return [];
				const point = value as Record<string, unknown>;
				return typeof point.x === "number" &&
					Number.isFinite(point.x) &&
					typeof point.y === "number" &&
					Number.isFinite(point.y)
					? [[id, { x: point.x, y: point.y }]]
					: [];
			}),
		);
		const candidate = parsed.viewport as Record<string, unknown> | undefined;
		const viewport =
			candidate &&
			typeof candidate.x === "number" &&
			Number.isFinite(candidate.x) &&
			typeof candidate.y === "number" &&
			Number.isFinite(candidate.y) &&
			typeof candidate.zoom === "number" &&
			Number.isFinite(candidate.zoom) &&
			candidate.zoom > 0
				? { x: candidate.x, y: candidate.y, zoom: candidate.zoom }
				: undefined;
		const selection = parseGraphSelection(parsed.selection);
		return {
			positions: Object.keys(positions).length ? positions : undefined,
			viewport,
			...(selection !== undefined ? { selection } : {}),
		};
	} catch {
		return {};
	}
}

function parseGraphSelection(
	value: unknown,
): GraphSelection | null | undefined {
	if (value === null) return null;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const candidate = value as Record<string, unknown>;
	if (
		(candidate.kind === "node" || candidate.kind === "edge") &&
		typeof candidate.id === "string"
	) {
		return { kind: candidate.kind, id: candidate.id };
	}
	if (
		candidate.kind === "guard" &&
		typeof candidate.id === "string" &&
		typeof candidate.nodeId === "string" &&
		(candidate.port === "in" || candidate.port === "out")
	) {
		return {
			kind: "guard",
			id: candidate.id,
			nodeId: candidate.nodeId,
			port: candidate.port,
		};
	}
	if (candidate.kind === "variable" && typeof candidate.id === "string") {
		return { kind: "variable", id: candidate.id };
	}
	return undefined;
}

export function storeGraphViewState(storageKey: string, update?: GraphViewState, replacePositions = false) {
	try {
		if (!update) {
			sessionStorage.removeItem(storageKey);
			return;
		}
		const current = readGraphViewState(storageKey);
		const next: GraphViewState = {
			...current,
			...update,
			positions: replacePositions ? update.positions :
				current.positions || update.positions
					? { ...current.positions, ...update.positions }
					: undefined,
		};
		sessionStorage.setItem(storageKey, JSON.stringify(next));
	} catch {
		// Browser-local graph positioning must not block Graph interaction.
	}
}
