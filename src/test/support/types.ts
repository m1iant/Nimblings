import type { DraftGraph } from "../../graph";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export type JsonObject = { [key: string]: JsonValue };
export type JsonArray = JsonValue[];

export type GoldenGraphFixtureKind =
	| "baseline"
	| "topology"
	| "scenario"
	| "compiler";

export type GoldenGraphFixture = {
	fixture_schema_version: 1;
	fixture_id: string;
	fixture_kind: GoldenGraphFixtureKind;
	description: string;
	graph: DraftGraph;
	expected: {
		graph_node_order: string[];
		graph_edge_order: string[];
		fake_ai_completion_fixture_id?: string;
	};
};

export type MaybePromise<T> = T | Promise<T>;
