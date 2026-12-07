/** Current response hashes and classification live outside the two-file recording directory. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { stableJson } from "../../../../storage";
import type { LoadedScenarioInput } from "./scenarioInput";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().trim().min(1);
const originalSchema = z.object({
	commit: z.string().regex(/^[a-f0-9]{40}$/),
	conversation_path: z.string().regex(/^src\/test\/data\/scenarios\/[a-z0-9][a-z0-9-]*\/conversation\.jsonl$/),
	entry_id: text, sha256,
}).strict();
const common = { entry_id: text, sha256, reason: text };
export const ResponseProvenanceSchema = z.object({
	schema_version: z.literal(1), scenario_id: text,
	responses: z.array(z.discriminatedUnion("classification", [
		z.object({ ...common, classification: z.literal("migrated"), original: originalSchema.optional() }).strict(),
		z.object({ ...common, classification: z.literal("modified"), original: originalSchema.optional() }).strict(),
		z.object({ ...common, classification: z.literal("authored") }).strict(),
	])).max(1_000),
}).strict();
export type ResponseProvenanceManifest = z.infer<typeof ResponseProvenanceSchema>;
const repositoryRoot = resolve(import.meta.dirname, "../../../../..");
const admitted = new WeakMap<LoadedScenarioInput, ResponseProvenanceManifest>();

/** Hash complete JSON entries, ignoring whitespace, object key order and prototypes. */
export function responseEntrySha256(entry: unknown): string {
	return createHash("sha256").update(stableJson(JSON.parse(JSON.stringify(entry)))).digest("hex");
}

export function responseProvenanceReference(description: string, scenarioId: string): string | undefined {
	const markers = [...description.matchAll(/\[response-provenance:([^\]]*)\]/gu)];
	if (!markers.length && !description.includes("[response-provenance:")) return undefined;
	const expected = `src/test/scenario-provenance/${scenarioId}.json`;
	if (markers.length !== 1 || markers[0]![1] !== expected || description.split("[response-provenance:").length !== 2) {
		throw new Error("Response provenance must reference its one fixed repository path.");
	}
	return expected;
}

export function readResponseProvenanceFile(reference: string): unknown {
	if (!/^src\/test\/scenario-provenance\/[a-z0-9][a-z0-9-]*\.json$/u.test(reference)) throw new Error("Invalid provenance path.");
	const path = resolve(repositoryRoot, reference);
	const stat = lstatSync(path);
	if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576) throw new Error("Response provenance must be a bounded regular file.");
	return JSON.parse(readFileSync(path, "utf8"));
}

export function validateResponseProvenance(
	input: Readonly<{ scenario: Pick<LoadedScenarioInput["scenario"], "scenario_id">; conversation: LoadedScenarioInput["conversation"] }>,
	value: unknown,
): ResponseProvenanceManifest {
	const manifest = ResponseProvenanceSchema.parse(value);
	if (manifest.scenario_id !== input.scenario.scenario_id) throw new Error("Response provenance Scenario identity mismatch.");
	const responses = input.conversation.filter(entry => entry.kind === "model_response");
	if (manifest.responses.length !== responses.length) throw new Error("Response provenance count mismatch.");
	const seen = new Set<string>();
	for (const row of manifest.responses) {
		const entry = responses.find(entry => entry.entry_id === row.entry_id);
		if (seen.has(row.entry_id) || !entry) throw new Error("Response provenance entry is duplicate or unknown.");
		seen.add(row.entry_id);
		if (responseEntrySha256(entry) !== row.sha256) throw new Error(`Response provenance current hash mismatch: ${row.entry_id}`);
	}
	// Keep validated audit facts immutable for the lifetime of the admitted input.
	for (const row of manifest.responses) {
		if (row.classification !== "authored" && row.original) Object.freeze(row.original);
		Object.freeze(row);
	}
	Object.freeze(manifest.responses);
	return Object.freeze(manifest);
}

export function admitResponseProvenance(input: LoadedScenarioInput, value: unknown): void {
	const reference = responseProvenanceReference(input.scenario.description, input.scenario.scenario_id);
	if (!reference && value === undefined) return;
	if (!reference || value === undefined) throw new Error("Declared response provenance must be supplied and validated.");
	admitted.set(input, validateResponseProvenance(input, value));
}
export function scenarioResponseProvenance(input: LoadedScenarioInput): ResponseProvenanceManifest | undefined { return admitted.get(input); }

export function buildResponseProvenanceReport(manifest: ResponseProvenanceManifest, consumption: readonly Readonly<Record<string, unknown>>[]) {
	const authored = manifest.responses.filter(row => row.classification === "authored").map(row => ({
		...row, consumption_state: consumption.find(entry => entry.entry_id === row.entry_id)?.state ?? "not_claimed",
	}));
	return {
		schema_version: 1, scenario_id: manifest.scenario_id,
		counts: { total: manifest.responses.length, migrated: manifest.responses.filter(row => row.classification === "migrated").length, modified: manifest.responses.filter(row => row.classification === "modified").length, authored: authored.length },
		authored_responses: authored,
	};
}
