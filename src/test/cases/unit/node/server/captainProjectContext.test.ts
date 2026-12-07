import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createCaptainGraphGeneratorProjectContextFileProvider } from "../../../../../server/captain/captainGraphProjectContext";
import { buildCaptainModelRequest } from "../../../../../turnLoop";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import { fitModelRequestToBudget, ModelContextBudgetError } from "../../../../../modelContext";

describe("Captain project instructions", () => {
	it("keeps AGENTS.md in the fixed request context across history compaction and reloads changed instructions", async () => {
		const projectRoot = mkdtempSync(join(tmpdir(), "nimblings-root-project-context-"));
		try {
			writeFileSync(join(projectRoot, "nimblings.md"), "Legacy project context.");
			const provider = createCaptainGraphGeneratorProjectContextFileProvider();
			const input = { sessionId: "session_captain", projectRoot, messageText: "Inspect the project.", requestedBy: { actorId: "actor_captain" } };
			expect(await provider(input)).toEqual({ title: "nimblings.md", text: "Legacy project context." });

			writeFileSync(join(projectRoot, "AGENTS.md"), "Current project rule: keep the verified result.");
			const projectContext = await provider(input);
			expect(projectContext).toEqual({ title: "AGENTS.md", text: "Current project rule: keep the verified result." });
			if (!projectContext || typeof projectContext === "string") throw new Error("Expected structured project context.");
			const request = buildCaptainModelRequest({ model: { provider_id: "fake", model_id: "captain" } }, {
				...input, projectContext, tools: [],
			});
			const oldHistory = { kind: "history" as const, role_hint: "assistant" as const,
				layer: "owning_actor_history" as const, priority: 7, text: "Old evidence. ".repeat(100_000) };
			const long = { ...request, input: [...request.input, oldHistory] };
			// Over budget, only the history asks for compaction; the instructions are a fixed part of every request.
			let refusal: unknown;
			try { fitModelRequestToBudget(long); } catch (error) { refusal = error; }
			expect(refusal).toBeInstanceOf(ModelContextBudgetError);
			expect((refusal as ModelContextBudgetError).detail.reason).toBe("history_exceeds_budget");
			expect((refusal as ModelContextBudgetError).detail.fixed_parts.context_tokens).toBeGreaterThan(0);
			// The compaction request is the same request plus the checkpoint ask, so the summariser reads them too.
			expect(buildContextCompactionRequestFrom(long).input.find((item) => item.layer === "session_project_context")?.text)
				.toContain("Current project rule: keep the verified result.");

			writeFileSync(join(projectRoot, "AGENTS.md"), "Updated project rule.");
			expect(await provider(input)).toEqual({ title: "AGENTS.md", text: "Updated project rule." });
			expect(await createCaptainGraphGeneratorProjectContextFileProvider({ fileName: "nimblings.md" })(input))
				.toEqual({ title: "nimblings.md", text: "Legacy project context." });
			expect(() => createCaptainGraphGeneratorProjectContextFileProvider({ fileName: "" })).toThrow("Invalid project context file name");
		} finally {
			rmSync(projectRoot, { recursive: true, force: true });
		}
	});
});
