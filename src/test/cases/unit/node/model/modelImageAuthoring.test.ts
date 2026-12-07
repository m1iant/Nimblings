import { describe, expect, it } from "vitest";
import { createAuthoringWaitingResponse } from "../../../../tooling/replay/engine/scenarioInput";
import {
	authoringCaller,
	baseScenario,
	parse,
	captainMessage,
} from "../../../../support/replay/engine/scenarioInputHarness.support";
import type { ModelInputImagePart } from "../../../../../core";
import type { ModelRequest } from "../../../../../model";
import {
	buildCaptainModelRequest,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
} from "../../../../../turnLoop";

const image: ModelInputImagePart = {
	type: "image",
	artifact_id: `artifact_${"a".repeat(32)}`,
	source_item_id: `item_${"b".repeat(32)}`,
	part_ordinal: 1,
	sha256: "c".repeat(64),
	mime: "image/png",
	size_bytes: 70,
	width: 1,
	height: 1,
	detail: "auto",
};
function inputRequest(part: unknown): ModelRequest {
	return buildCaptainModelRequest(
		{ model: { provider_id: "openai", model_id: "gpt-6-astra" } },
		{
			sessionId: "session_fixture",
			projectRoot: "/temporary/image-authoring-fixture",
			messageText: "Describe",
			messageContent: [
				{ type: "text", text: "Describe" },
				part as ModelInputImagePart,
			],
			tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
			requestedBy: {
				actorId: "actor_fixture",
				conversationId: "conversation_fixture",
				turnId: "turn_fixture",
			},
		},
	);
}
describe("strict image authoring request snapshots", () => {
	it("accepts typed ordered image locators and retains content fingerprints", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(inputRequest(image)),
		);
		const serialized = JSON.stringify(result);
		expect(serialized).toContain(image.sha256);
		expect(serialized).not.toContain(image.artifact_id);
		expect(serialized).not.toContain(image.source_item_id);
		expect(serialized).not.toContain("base64");
	});
	it.each([
		{ ...image, url: "https://invalid.example/image" },
		{ ...image, bytes: [1, 2, 3] },
		{ ...image, sha256: "invalid" },
		{ ...image, detail: "original" },
		{ ...image, artifact_id: "anything_<generated>" },
		{ type: "unknown", value: {} },
	])("rejects arbitrary or malformed part %#", (part) => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		expect(() =>
			createAuthoringWaitingResponse(
				loaded,
				authoringCaller(inputRequest(part)),
			),
		).toThrow();
	});
});
