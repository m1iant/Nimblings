

import { describe, expect, it } from "vitest";
import {
	createSkillLoadToolHandlers,
	createSkillResourceReadToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";

describe("tools invocation service: skill tools", () => {
	it("loads skills through tool:skill.load without auto-running resources", async () => {
		let capabilityInput: unknown;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillLoadToolHandlers({
					loadSkill(request) {
						capabilityInput = request;
						return {
							ok: true,
							name: request.name,
							description: "Use when reviewing UI implementation.",
							content_hash: "hash_frontend",
							instructions: "# Frontend Review\n\nCheck layout.",
							frontmatter: { owner: "fixture" },
							resources: {
								has_scripts: true,
								has_references: true,
							},
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.load",
			input: {
				name: "frontend-review",
				expected_content_hash: "hash_frontend",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_load",
			operation_id: "operation_skill_load",
			provenance: {},
		});

		expect(capabilityInput).toEqual({
			name: "frontend-review",
			expected_content_hash: "hash_frontend",
		});
		expect(result.result).toMatchObject({
			ok: true,
			modelText: "# Frontend Review\n\nCheck layout.",
			structured: {
				kind: "skill.loaded",
				skill_revision_id: expect.stringMatching(/^skill_revision_/),
				name: "frontend-review",
				content_hash: "hash_frontend",
				resources: {
					has_scripts: true,
					has_references: true,
				},
			},
		});
		expect(
			result.result.structured as Record<string, unknown>,
		).not.toHaveProperty("instructions");
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("records skill load failures through tool:skill.load", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillLoadToolHandlers({
					loadSkill() {
						return {
							ok: false,
							code: "skill_not_found",
							message: "Skill not found: missing",
							structured: { name: "missing" },
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.load",
			input: { name: "missing" },
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_missing",
			operation_id: "operation_skill_missing",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "skill_not_found" },
			structured: { name: "missing" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects schema-invalid tool:skill.load input without calling the loader", async () => {
		let called = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillLoadToolHandlers({
					loadSkill() {
						called = true;
						throw new Error("loader should not be called");
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.load",
			input: { name: 7 },
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_invalid",
			operation_id: "operation_skill_invalid",
			provenance: {},
		});

		expect(called).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("reads skill resources through injected tool:skill.resource.read", async () => {
		const content = "# Layout\n\nCheck alignment.\n";
		let capabilityInput: unknown;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillResourceReadToolHandlers({
					readSkillResource(request) {
						capabilityInput = request;
						return {
							ok: true,
							skill_name: request.name,
							resource_kind: "reference",
							relative_path: request.relative_path,
							content_hash: "hash_layout_resource",
							size_bytes: Buffer.byteLength(content, "utf8"),
							mime: "text/markdown",
							content,
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.resource.read",
			input: {
				name: "frontend-review",
				relative_path: "references/layout.md",
				expected_content_hash: "hash_layout_resource",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_resource_read",
			operation_id: "operation_skill_resource_read",
			provenance: {},
		});

		expect(capabilityInput).toEqual({
			name: "frontend-review",
			relative_path: "references/layout.md",
			expected_content_hash: "hash_layout_resource",
		});
		expect(result.result).toMatchObject({
			ok: true,
			modelText: content,
			structured: {
				kind: "skill.resource_read",
				skill_resource_revision_id: expect.stringMatching(
					/^skill_resource_revision_/,
				),
				skill_revision_id: expect.stringMatching(/^skill_revision_/),
				skill_name: "frontend-review",
				resource_kind: "reference",
				relative_path: "references/layout.md",
				content_hash: "hash_layout_resource",
				size_bytes: Buffer.byteLength(content, "utf8"),
				mime: "text/markdown",
				preview: content,
				truncated: false,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
		expect(persistence.events[0]).toMatchObject({
			payload: {
				tool_kind: "skill_loader",
				tool_id: "tool:skill.resource.read",
			},
			request_identity: {
				input: {
					name: "frontend-review",
					relative_path: "references/layout.md",
					expected_content_hash: "hash_layout_resource",
				},
			},
		});
	});

	it("bounds skill resource previews and keeps full resource content behind refs", async () => {
		const sentinel = "SENTINEL_AFTER_PREVIEW";
		const preview = "a".repeat(16 * 1024);
		const content = `${preview}${sentinel}`;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillResourceReadToolHandlers({
					readSkillResource(request) {
						return {
							ok: true,
							skill_name: request.name,
							resource_kind: "reference",
							relative_path: request.relative_path,
							content_hash: "hash_large_resource",
							size_bytes: Buffer.byteLength(content, "utf8"),
							mime: "text/markdown",
							content,
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.resource.read",
			input: {
				name: "frontend-review",
				relative_path: "references/large.md",
				expected_content_hash: "hash_large_resource",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_large_resource_read",
			operation_id: "operation_skill_large_resource_read",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: preview,
			structured: {
				kind: "skill.resource_read",
				skill_resource_revision_id: expect.stringMatching(
					/^skill_resource_revision_/,
				),
				skill_name: "frontend-review",
				relative_path: "references/large.md",
				content_hash: "hash_large_resource",
				size_bytes: Buffer.byteLength(content, "utf8"),
				mime: "text/markdown",
				preview,
				truncated: true,
			},
		});
		expect(result.result.modelText).not.toContain(sentinel);
		expect(
			(result.result.structured as Record<string, unknown>).preview,
		).not.toContain(sentinel);
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(JSON.stringify(result.result)).not.toContain(sentinel);
	});

	it("records skill resource read failures through tool:skill.resource.read", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillResourceReadToolHandlers({
					readSkillResource() {
						return {
							ok: false,
							code: "skill_resource_not_found",
							message: "Skill resource not found: references/missing.md",
							structured: {
								kind: "skill.resource_read",
								skill_name: "frontend-review",
								relative_path: "references/missing.md",
							},
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.resource.read",
			input: {
				name: "frontend-review",
				relative_path: "references/missing.md",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_resource_missing",
			operation_id: "operation_skill_resource_missing",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "skill_resource_not_found" },
			structured: {
				kind: "skill.resource_read",
				skill_name: "frontend-review",
				relative_path: "references/missing.md",
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects unsafe tool:skill.resource.read paths before calling the reader", async () => {
		let called = false;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillResourceReadToolHandlers({
					readSkillResource() {
						called = true;
						throw new Error("reader should not be called");
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.resource.read",
			input: {
				name: "frontend-review",
				relative_path: "../secrets.md",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_resource_invalid_path",
			operation_id: "operation_skill_resource_invalid_path",
			provenance: {},
		});

		expect(called).toBe(false);
		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_invalid" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("rejects stale tool:skill.resource.read expected content hashes", async () => {
		const content = "fresh content\n";
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createSkillResourceReadToolHandlers({
					readSkillResource(request) {
						return {
							ok: true,
							skill_name: request.name,
							relative_path: request.relative_path,
							content_hash: "fresh_hash",
							size_bytes: Buffer.byteLength(content, "utf8"),
							mime: "text/plain",
							content,
						};
					},
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:skill.resource.read",
			input: {
				name: "frontend-review",
				relative_path: "references/layout.md",
				expected_content_hash: "stale_hash",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_skill_resource_stale",
			operation_id: "operation_skill_resource_stale",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "skill_resource_hash_mismatch" },
			structured: {
				kind: "skill.resource_read",
				skill_name: "frontend-review",
				relative_path: "references/layout.md",
				expected_content_hash: "stale_hash",
				actual_content_hash: "fresh_hash",
			},
		});
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});
});
