import type {
	GraphLayoutDTO,
	GraphLayoutEdgeDTO,
	GraphLayoutNodeDTO,
	GraphLayoutRegionDTO,
	GraphVisualEdgeDTO,
	GraphVisualNodeDTO,
} from "./canvasDto";
import type { GraphRegionDTO } from "./regions";

export type GraphLayoutCache = {
	get(cacheKey: string): Promise<GraphLayoutDTO | null>;
	put(cacheKey: string, layout: GraphLayoutDTO): Promise<void>;
};

/** What a layout engine places: node sizes are fixed by shape, regions nest. */
export type GraphLayoutInput = {
	nodes: readonly GraphVisualNodeDTO[];
	edges: readonly GraphVisualEdgeDTO[];
	regions: readonly GraphRegionDTO[];
	/** Edges that return to a loop's first node: they do not push their target below their source. */
	back_edge_ids: ReadonlySet<string>;
};

export type GraphLayoutResult = {
	nodes: GraphLayoutNodeDTO[];
	edges: GraphLayoutEdgeDTO[];
	regions: GraphLayoutRegionDTO[];
};

export type GraphLayoutEngine = {
	readonly engine: GraphLayoutDTO["engine"];
	layout(input: GraphLayoutInput): Promise<GraphLayoutResult>;
};

export function buildGraphLayoutCacheKey(input: {
	engine: GraphLayoutDTO["engine"];
	graph_hash: string;
}): string {
	return ["graphLayout", input.engine, "down", input.graph_hash].join(":");
}

/** The layout of one Graph structure, computed once per engine and kept in the cache. */
export async function getOrComputeGraphLayout(input: {
	graph_hash: string;
	layout: GraphLayoutInput;
	engine: GraphLayoutEngine;
	cache?: GraphLayoutCache;
}): Promise<GraphLayoutDTO> {
	const cacheKey = buildGraphLayoutCacheKey({
		engine: input.engine.engine,
		graph_hash: input.graph_hash,
	});
	const cached = await input.cache?.get(cacheKey);
	if (cached?.cache_key === cacheKey && cached.graph_hash === input.graph_hash) return cached;
	const result = await input.engine.layout(input.layout);
	const layout: GraphLayoutDTO = {
		engine: input.engine.engine,
		direction: "down",
		graph_hash: input.graph_hash,
		cache_key: cacheKey,
		...result,
	};
	await input.cache?.put(cacheKey, layout);
	return layout;
}
