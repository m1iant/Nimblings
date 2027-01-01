import { expect, it } from "vitest";
import { normalizeModelRequestForRecording, isModelRequestNormalizationEvidenceAllowed } from "../../../../../model/recording/recordedProviderAdapter";
import { getModelRequestRecordingNormalizationAuthority, markModelRequestForRecordingNormalization } from "../../../../../modelContext/recordingNormalization";
import type { ModelRequest } from "../../../../../modelContext";

it("normalizes only structured file and image identifiers while preserving recording authority", () => {
	const text = "artifact_" + "c".repeat(32);
	function make(id: string): ModelRequest {
		const ref = { artifact_id: "artifact_" + id.repeat(32), source_item_id: "item_" + id.repeat(32), sha256: "a".repeat(64), size_bytes: 10 };
		return markModelRequestForRecordingNormalization({ model: { provider_id: "fake", model_id: "test" }, provenance: {},
			input: [{ kind: "history", layer: "owning_actor_history", text, priority: 1, content: [
				{ type: "text", text }, { ...ref, type: "file", mime: "text/plain", filename: "a.txt", part_ordinal: 1 },
				{ ...ref, type: "image", mime: "image/png", width: 1, height: 1, detail: "auto", part_ordinal: 2 },
			] }] }, { source: "llm_context_builder" });
	}
	const request = make("a");
	const result = normalizeModelRequestForRecording(request);
	expect(result.value).toEqual(normalizeModelRequestForRecording(make("b")).value);
	expect(result.report.replacement_count).toBe(4);
	expect(JSON.stringify(result.value)).toContain(text);
	expect(JSON.stringify(request)).not.toContain("[Attachment");
	expect(isModelRequestNormalizationEvidenceAllowed("image_input_reference", "$.input[0].content[0].text", result.value)).toBe(false);
	expect(getModelRequestRecordingNormalizationAuthority(request)).toBeDefined();
	expect(() => markModelRequestForRecordingNormalization(request, { source: "llm_context_builder" })).toThrow();
	expect(() => { request.input[0]!.text = "changed"; getModelRequestRecordingNormalizationAuthority(request); }).toThrow();
});
