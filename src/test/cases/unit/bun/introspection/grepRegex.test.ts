import { expect, it } from "vitest";
import { readContent } from "../../../../../introspection/contentRead";
import { grepIntrospectionValue } from "../../../../../introspection/grep";

it("does not leave a VM execution deadline on subsequent Bun work", async () => {
	for (const query of [".", "^ready$", "QA|Visual|Implementation"])
		grepIntrospectionValue({ content: readContent("ready\nQA") }, { query, regex: true });
	// Regression for a real Gallery Replay crash: Bun's VM timeout remained
	// active after matching and killed later ordinary model-request processing.
	const start = performance.now();
	while (performance.now() - start < 200) Math.sqrt(performance.now());
	await Promise.resolve();
	expect(grepIntrospectionValue({ content: readContent("ready") }, { query: "^ready$", regex: true }))
		.toMatchObject({ matched_lines: 1, selection_complete: true });
});
