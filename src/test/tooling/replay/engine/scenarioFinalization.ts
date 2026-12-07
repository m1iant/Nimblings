import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseScenarioInputDocuments } from "./scenarioInput";
import { readResponseProvenanceFile } from "./responseProvenance";
import { admitRuntimeReferences, loadRuntimeReferences, runtimeReferenceManifestPath, runtimeReferences, usedRuntimeReferenceBindings } from "./runtimeReferenceManifest";

/** Run after complete offline authoring. Responses and their provenance are never rewritten. */
export function finalizeScenarioRecording(directory: string): { input_state: "strict_ready"; retained: number; removed: number } {
    const names = ["conversation.jsonl", "scenario.json"];
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory() || JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(names))
        throw new Error("Finalization requires one plain normalized Scenario directory.");
    for (const name of names) {
        const file = lstatSync(join(directory, name));
        if (!file.isFile() || file.isSymbolicLink()) throw new Error("Finalization requires regular input files.");
    }
    const definitionPath = join(directory, "scenario.json");
    const definition = readFileSync(definitionPath, "utf8");
    const conversation = readFileSync(join(directory, "conversation.jsonl"), "utf8");
    const original = parseScenarioInputDocuments(definition, conversation, "registered", readResponseProvenanceFile);
    // Validate every source before pruning, including unused evidence in an already strict recording.
    const authoring = { ...original, scenario: { ...original.scenario, input_state: "authoring" as const } };
    loadRuntimeReferences(authoring, directory);
    const prior = runtimeReferences(authoring);
    const bindings = usedRuntimeReferenceBindings(original.model_responses.map(call => call.response), prior.bindings);
    const strictDefinition = `${JSON.stringify({ ...JSON.parse(definition), input_state: "strict_ready" }, null, 2)}\n`;
    const strict = parseScenarioInputDocuments(strictDefinition, conversation, "registered", readResponseProvenanceFile);
    const manifest = admitRuntimeReferences(strict, { ...prior, bindings });
    const sidecarPath = runtimeReferenceManifestPath(directory);
    const replace = (path: string, content: string) => {
        const temporary = `${path}.${process.pid}.tmp`;
        writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
        try {
            renameSync(temporary, path);
        } finally { if (existsSync(temporary)) unlinkSync(temporary); }
    };
    // A pruned manifest is valid for either state, so publish it before strict_ready.
    if (existsSync(sidecarPath)) replace(sidecarPath, `${JSON.stringify(manifest, null, 2)}\n`);
    replace(definitionPath, strictDefinition);
    return { input_state: "strict_ready", retained: bindings.length, removed: prior.bindings.length - bindings.length };
}
