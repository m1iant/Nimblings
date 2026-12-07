import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { captureVisibilityScene, visibilityScenes } from "../../../../support/fixtures/promptEvaluation/toolVisibilityCapture.support";

describe("offline post-refusal provider request capture", () => {
	for (const scene of visibilityScenes) it(scene, async () => {
		const temporary = !process.env.NIMBLINGS_VISIBILITY_CAPTURE_OUT;
		const output = process.env.NIMBLINGS_VISIBILITY_CAPTURE_OUT ?? mkdtempSync(join(tmpdir(), "visibility-capture-"));
		try { expect((await captureVisibilityScene(scene, output)).raw_artifact_matches_wire).toBe(true); }
		finally { if (temporary) rmSync(output, { recursive: true, force: true }); }
	});
});
