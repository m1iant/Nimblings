import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	type AppServerContext,
	getOperationDetailRoute,
	readElementPage,
	readOperationDetail,
	readOperationDetailAtEventSeq,
} from "../../../../../server";
import {
	type JsonValue,
	materializeUserVisibleRuntimeText,
	USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
} from "../../../../../core";
import {
	completeModelCall,
	completeToolInvocation,
	completeTypeScriptExecution,
	createActorConversation,
	createFlowRun,
	createGraphSnapshot,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageToolInvocationPersistence,
	readLatestEventSeq,
	type SessionDbHandle,
	type SqliteParams,
	markFlowRunRunning,
	startInputRequest,
	startModelCall,
	startNodeRun,
	startToolInvocation,
	startTurn,
	startTypeScriptExecution,
	submitCommand,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { transitionOperationRunningInTx } from "../../../../../storage/operations/operationWriter";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createSkillLoadToolHandlers,
	createSkillResourceReadToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	type AnyToolHandler,
	type ToolInvocationService,
} from "../../../../../tools";
import { OperationDetailBody, InlineOperationDetails } from "../../../../../webUI/operations/operationDetailContent";
import {
	materializeUserVisibleToolJson,
	materializeUserVisibleToolText,
} from "../../../../../server/operations/toolDetailMaterialization";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	expectPublicFailureTextAsRecorded,
	expectPublicRuntimeValueAsRecorded,
	publicFailureTextAdversary,
} from "../../../../support/fixtures/publicFailureTextFixture.support";

describe("server command boundary: Fresh Operation detail DTOs", () => {
	it("assembles TypeScript execution OperationDetailDTOs from Fresh shared-PK facts", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const graph = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("typescript", { code: "return String(21 * 2)" })
			.end("end")
			.edge("edge_start_typescript", "start", "typescript")
			.edge("edge_typescript_end", "typescript", "end")
			.build();
		const node = prepareFreshNode(db, {
			suffix: "detail_typescript",
			graph,
			graphNodeId: "typescript",
		});

		startTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_app_detail",
			node_run_id: node.nodeRunId,
			input: { source: "return String(21 * 2)" },
			created_at: at(10),
		});
		completeTypeScriptExecution(db, {
			typescript_execution_id: "typescript_execution_app_detail",
			outcome: "success",
			result: {
				value: { answer: "secret-typescript-result" },
				writes: [
					{ name: "secret-typescript-write", value: "secret-write-value" },
				],
			},
			diagnostics: [
				{
					code: "ts_ok",
					severity: "info",
					message: "secret-typescript-diagnostic",
					path: ["secret-typescript-path"],
				},
			],
			terminal_at: at(11),
		});

		const detail = await readOperationDetail(
			context,
			"typescript_execution_app_detail",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "typescript",
			content_refs: [],
			evidence_refs: [],
			view: {
				kind: "typescript",
				typescript_execution_id: "typescript_execution_app_detail",
				operation_status: "finished",
				outcome: "success",
				has_result: true,
				has_diagnostics: true,
				source_preview: "return String(21 * 2)",
				flow_run_id: node.flowRunId,
				node_run_id: node.nodeRunId,
				graph_snapshot_id: node.graphSnapshotId,
				graph_node_id: "typescript",
				created_at: at(10),
				updated_at: at(11),
				terminal_at: at(11),
			},
		});
		const serializedDetail = JSON.stringify(detail);
		expect(serializedDetail).toContain("secret-typescript-result");
		expect(serializedDetail).toContain("secret-typescript-diagnostic");
		expect(serializedDetail).not.toContain("request_ref_json");
		expect(serializedDetail).not.toContain("result_json");
		expect(serializedDetail).not.toContain("diagnostics_json");
		expect(serializedDetail).not.toContain("graph_version_id");
		expect(serializedDetail).not.toContain("last_event_seq");
		expect(serializedDetail).not.toContain("created_event_seq");
		await expect(
			getOperationDetailRoute(context, {
				sessionId: "session_app_server",
				operationId: "typescript_execution_app_detail",
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: { status: "ok", detail_kind: "typescript" },
		});
	});

	it("reads Decision source from its executed snapshot after the Graph selects a newer revision", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const source = 'return "pass";';
		const graph = createGraphFixtureBuilder()
			.start("start")
			.decisionNode("decision", { code: source })
			.end("end")
			.edge("start_decision", "start", "decision")
			.edge("decision_end", "decision", "end", { condition: {
				kind: "decision_case",
				value: "pass",
			} })
			.build();
		const node = prepareFreshNode(db, {
			suffix: "decision_source",
			graph,
			graphNodeId: "decision",
		});
		const { typescript_execution_id: operationId } = startTypeScriptExecution(
			db,
			{
				node_run_id: node.nodeRunId,
				execution_kind: "decision",
				input: { incoming_result_ids: [] },
				created_at: at(10),
			},
		);
		completeTypeScriptExecution(db, {
			typescript_execution_id: operationId,
			outcome: "success",
			result: { decision_value: "pass", selected_edge_id: "decision_end" },
			diagnostics: [],
			terminal_at: at(11),
		});
		const newer = structuredClone(graph);
		const decision = newer.nodes.find(
			(candidate) => candidate.kind === "DecisionNode",
		);
		if (decision?.kind !== "DecisionNode")
			throw new Error("Decision fixture missing");
		decision.config.code = 'return "newer-revision-must-not-appear";';
		createGraphSnapshot(db, {
			graph_id: "graph_operation_detail_decision_source",
			graph_snapshot_id: "snapshot_decision_source_newer",
			graph_json: graphSnapshotDocument(newer),
			select: true,
			created_at: at(12),
		});
		const detail = await readOperationDetail(context, operationId);
		expect(detail).toMatchObject({
			status: "ok",
			view: {
				kind: "typescript",
				typescript_execution_id: operationId,
				source_preview: source,
				graph_snapshot_id: node.graphSnapshotId,
				node_run_id: node.nodeRunId,
				result_value: {
					decision_value: "pass",
					selected_edge_id: "decision_end",
				},
			},
		});
		expect(JSON.stringify(detail)).not.toContain(
			"newer-revision-must-not-appear",
		);
	});

	it("exposes cancellation detail on Fresh model and Tool operations", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const adversary = publicFailureTextAdversary({
			prefix: "DIRECT_CANCELLATION",
			projectRoot: db.session.project_root,
			dbPath: db.session.db_path,
		});
		const captainTurn = prepareFreshCaptainTurn(db, "model_cancel");
		startModelCall(db, {
			model_call_id: "model_call_app_cancel",
			turn_id: captainTurn.turnId,
			provider_id: "openai",
			model_id: "gpt-5.5",
			created_at: at(20),
		});
		completeModelCall(db, {
			model_call_id: "model_call_app_cancel",
			outcome: "interrupted",
			stop_reason: adversary.text,
			error: {
				code: "interrupted",
				message: adversary.text,
				reason: adversary.text,
				retryable: false,
				provider_id: "openai",
				model_id: "gpt-5.5",
			},
			terminal_at: at(21),
		});

		const cancelledTools = [
			{
				operationId: "tool_invocation_app_cancel_mcp",
				toolId: "mcp:github.search",
				detailKind: "tool",
			},
			{
				operationId: "tool_invocation_app_cancel_skill",
				toolId: "tool:skill.load",
				detailKind: "tool",
			},
			{
				operationId: "tool_invocation_app_cancel_shell",
				toolId: "tool:shell.exec",
				detailKind: "shell",
			},
		] as const;
		for (const [index, fixture] of cancelledTools.entries()) {
			const toolOwner = prepareFreshOrdinaryTurn(
				db,
				`tool_cancel_${index}`,
				captainTurn.actorId,
			);
			startToolInvocation(db, {
				tool_invocation_id: fixture.operationId,
				tool_id: fixture.toolId,
				direct: {
					turn_id: toolOwner.turnId,
					input: { query: "issue" },
				},
				created_at: at(22 + index * 2),
			});
			completeToolInvocation(db, {
				tool_invocation_id: fixture.operationId,
				outcome: "cancelled",
				error: {
					code: "tool_cancelled",
					message: adversary.text,
					reason: adversary.text,
					retryable: false,
				},
				terminal_at: at(23 + index * 2),
			});
		}

		const modelDetail = await readOperationDetail(
			context,
			"model_call_app_cancel",
		);
		assertBoundedFailureFields(modelDetail, [
			"stop_reason",
			"cancellation.message",
			"cancellation.reason",
			"error.message",
		]);
		expect(modelDetail).toMatchObject({
			status: "ok",
			detail_kind: "model_debug",
			content_refs: [],
			view: {
				kind: "model_debug",
				model_call_id: "model_call_app_cancel",
				provider_id: "openai",
				model_id: "gpt-5.5",
				outcome: "interrupted",
				stop_reason: expect.stringContaining(adversary.safeMarker),
				stop_reason_omitted: true,
				stop_reason_omitted_chars: expect.any(Number),
				cancellation: {
					outcome: "interrupted",
					code: "interrupted",
					message: expect.stringContaining(adversary.safeMarker),
					message_omitted: true,
					reason: expect.stringContaining(adversary.safeMarker),
					reason_omitted: true,
					retryable: false,
				},
				error: {
					code: "interrupted",
					message: expect.stringContaining(adversary.safeMarker),
					message_omitted: true,
					retryable: false,
				},
			},
		});
		expectPublicFailureTextAsRecorded(JSON.stringify(modelDetail), adversary);

		for (const fixture of cancelledTools) {
			const toolDetail = await readOperationDetail(
				context,
				fixture.operationId,
			);
			expect(toolDetail).toMatchObject({
				status: "ok",
				detail_kind: fixture.detailKind,
				view: {
					tool_invocation_id: fixture.operationId,
					tool_id: fixture.toolId,
					outcome: "cancelled",
					cancellation: {
						outcome: "cancelled",
						code: "tool_cancelled",
						message: expect.stringContaining(adversary.safeMarker),
						message_omitted: true,
						reason: expect.stringContaining(adversary.safeMarker),
						reason_omitted: true,
						retryable: false,
					},
					error: {
						code: "tool_cancelled",
						message: expect.stringContaining(adversary.safeMarker),
						message_omitted: true,
						reason: expect.stringContaining(adversary.safeMarker),
						reason_omitted: true,
						retryable: false,
					},
				},
			});
			assertBoundedFailureFields(toolDetail, [
				"cancellation.message",
				"cancellation.reason",
				"error.message",
				"error.reason",
				...(fixture.toolId.startsWith("mcp:") ? ["mcp.error_message"] : []),
				...(fixture.toolId === "tool:skill.load"
					? ["skill.error_message"]
					: []),
			]);
			const serialized = JSON.stringify(toolDetail);
			expectPublicFailureTextAsRecorded(serialized, adversary);
			expect(serialized).not.toContain('"result_ok":true');
			if (fixture.toolId.startsWith("mcp:")) {
				expect(toolDetail).toMatchObject({
					view: {
						mcp: {
							error_message: expect.stringContaining(adversary.safeMarker),
							error_message_omitted: true,
						},
					},
				});
			}
			if (fixture.toolId === "tool:skill.load") {
				expect(toolDetail).toMatchObject({
					view: {
						skill: {
							error_message: expect.stringContaining(adversary.safeMarker),
							error_message_omitted: true,
						},
					},
				});
			}
		}
	});

	it("exposes normalized Fresh model error metadata without a legacy artifact reference", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const captainTurn = prepareFreshCaptainTurn(db, "model_rate_limit");
		startModelCall(db, {
			model_call_id: "model_call_app_rate_limit",
			turn_id: captainTurn.turnId,
			provider_id: "openai",
			model_id: "gpt-5.5",
			created_at: at(30),
		});
		completeModelCall(db, {
			model_call_id: "model_call_app_rate_limit",
			outcome: "failure",
			error: {
				code: "provider_rate_limited",
				message: "Provider rate limit exceeded.",
				retryable: true,
				provider_id: "openai",
				model_id: "gpt-5.5",
				provider_error_code: "rate_limit_exceeded",
				provider_status: 429,
				retry_after_ms: 2000,
				recovery_hint: "Retry after provider cooldown.",
			},
			terminal_at: at(31),
		});

		const detail = await readOperationDetail(
			context,
			"model_call_app_rate_limit",
		);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "model_debug",
			content_refs: [],
			view: {
				kind: "model_debug",
				model_call_id: "model_call_app_rate_limit",
				outcome: "failure",
				error: {
					code: "provider_rate_limited",
					message: "Provider rate limit exceeded.",
					retryable: true,
					provider_error_code: "rate_limit_exceeded",
					provider_status: 429,
					retry_after_ms: 2000,
					recovery_hint: "Retry after provider cooldown.",
					retry_backoff: {
						retryable: true,
						should_retry: true,
						delay_source: "retry_after",
						delay_ms: 5000,
					},
				},
			},
		});
		expect(JSON.stringify(detail)).not.toContain("error_json");
		expect(JSON.stringify(detail)).not.toContain("raw_error_ref");
	});

	it("uses one Skill projection across real load, resource, error, fixed, stored, reopen, route, and Web paths", async () => {
		let db = await openTempSessionDb();
		let context = detailContext(db);
		const adversary = publicFailureTextAdversary({
			prefix: "DIRECT_SKILL_PROJECTION",
			projectRoot: db.session.project_root,
			dbPath: db.session.db_path,
		});
		const directText = materializeUserVisibleRuntimeText(adversary.text);
		expectPublicRuntimeValueAsRecorded(directText, adversary);
		expect(directText).toMatchObject({ omitted: true });
		for (const assignment of [
			`OPENAI_API_KEY=${adversary.credentialValues.openAiApiKey}`,
			`client_secret=${adversary.credentialValues.clientSecret}`,
			`AWS_SECRET_ACCESS_KEY=${adversary.credentialValues.awsSecretAccessKey}`,
			`refresh_token=${adversary.credentialValues.refreshToken}`,
		]) {
			expect(directText.text).toContain(assignment);
		}
		expect(directText.text.match(/\ufffd/gu)).toHaveLength(2);
		expect(
			materializeUserVisibleRuntimeText("left\ud800middle\udc00right"),
		).toEqual({
			text: "left\ufffdmiddle\ufffdright",
			omitted: false,
			omittedChars: 0,
		});
		expect(
			materializeUserVisibleRuntimeText(
				"operation_id=operation_safe content_hash=content_hash_safe mime=text/plain status=failed monkey=banana",
			),
		).toEqual({
			text: "operation_id=operation_safe content_hash=content_hash_safe mime=text/plain status=failed monkey=banana",
			omitted: false,
			omittedChars: 0,
		});
		const pairEndingAtBudget = materializeUserVisibleRuntimeText(
			`${"x".repeat(USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS - 2)}\u{1f680}tail`,
		);
		expect(pairEndingAtBudget).toEqual({
			text: `${"x".repeat(USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS - 2)}\u{1f680}`,
			omitted: true,
			omittedChars: 4,
		});
		const pairCrossingBudget = materializeUserVisibleRuntimeText(
			`${"x".repeat(USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS - 1)}\u{1f680}tail`,
		);
		expect(pairCrossingBudget).toEqual({
			text: "x".repeat(USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS - 1),
			omitted: true,
			omittedChars: 6,
		});
		const structuredCredentials = materializeUserVisibleToolJson(
			{
				OPENAI_API_KEY: adversary.credentialValues.openAiApiKey,
				clientSecret: adversary.credentialValues.clientSecret,
				"private-key": adversary.credentialValues.awsSecretAccessKey,
				refresh_token: adversary.credentialValues.refreshToken,
				accessToken: adversary.credentialValues.refreshToken,
				token: adversary.credentialValues.refreshToken,
				operation_id: "operation_safe",
				content_hash: "content_hash_safe",
				mime: "text/plain",
				status: "failed",
				monkey: "banana",
				"display_\ud800_name": "safe",
				safe_text: "\udc00",
			}
		);
		expect(structuredCredentials).toEqual({
			value: {
				OPENAI_API_KEY: adversary.credentialValues.openAiApiKey,
				clientSecret: adversary.credentialValues.clientSecret,
				"private-key": adversary.credentialValues.awsSecretAccessKey,
				refresh_token: adversary.credentialValues.refreshToken,
				accessToken: adversary.credentialValues.refreshToken,
				token: adversary.credentialValues.refreshToken,
				operation_id: "operation_safe",
				content_hash: "content_hash_safe",
				mime: "text/plain",
				status: "failed",
				monkey: "banana",
				"display_\ufffd_name": "safe",
				safe_text: "\ufffd",
			},
			omitted: false,
			omittedChars: 0,
			omittedRecords: 0,
		});
		const loadHash = "a".repeat(64);
		const resourceHash = "b".repeat(64);
		const loadRevisionId = `skill_revision_${"c".repeat(64)}`;
		const resourceSkillRevisionId = `skill_revision_${"d".repeat(64)}`;
		const resourceRevisionId = `skill_resource_revision_${"e".repeat(64)}`;
		const loadOwner = prepareFreshCaptainTurn(db, "skill_projection");
		const resourceOwner = prepareFreshOrdinaryTurn(
			db,
			"skill_projection_resource",
			loadOwner.actorId,
		);
		const errorOwner = prepareFreshOrdinaryTurn(
			db,
			"skill_projection_error",
			loadOwner.actorId,
		);
		const service = createToolInvocationService({
			registry: createToolRegistry([
				...createSkillLoadToolHandlers({
					loadSkill(request) {
						if (request.name.startsWith("error:")) {
							return {
								ok: false,
								code: "skill_not_found",
								message: adversary.text,
								structured: {
									kind: "skill.load_failed",
									skill_name: adversary.text,
									description: adversary.text,
									preview: adversary.text,
									relative_path: adversary.text,
									path: adversary.text,
									diagnostic_path: adversary.text,
									content_hash: adversary.text,
									skill_revision_id: adversary.text,
									mime: adversary.text,
								},
							};
						}
						return {
							ok: true,
							name: adversary.text,
							description: adversary.text,
							content_hash: loadHash,
							instructions: adversary.text,
							skill_revision_id: loadRevisionId,
							frontmatter: { display: adversary.text },
							resources: { diagnostic: adversary.text },
						};
					},
				}).map((handler) =>
					withSafeFixtureArtifact(handler, "safe Skill load artifact"),
				),
				...createSkillResourceReadToolHandlers({
					readSkillResource() {
						return {
							ok: true,
							skill_name: adversary.text,
							resource_kind: "reference",
							relative_path: adversary.text,
							content_hash: resourceHash,
							skill_revision_id: resourceSkillRevisionId,
							skill_resource_revision_id: resourceRevisionId,
							size_bytes: Buffer.byteLength(adversary.text, "utf8"),
							mime: "text/markdown",
							content: adversary.text,
							text: adversary.text,
						};
					},
				}).map((handler) =>
					withSafeFixtureArtifact(handler, "safe Skill resource artifact"),
				),
			]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});

		const load = await executeModelOriginTool(db, loadOwner, service, {
			suffix: "skill_projection_load",
			toolId: "tool:skill.load",
			input: {
				name: `load:${adversary.text}`,
				expected_content_hash: loadHash,
			},
		});
		const resource = await executeModelOriginTool(db, resourceOwner, service, {
			suffix: "skill_projection_resource",
			toolId: "tool:skill.resource.read",
			input: {
				name: `resource:${adversary.text}`,
				relative_path: "references/public-audit.md",
				expected_content_hash: resourceHash,
			},
		});
		const failure = await executeModelOriginTool(db, errorOwner, service, {
			suffix: "skill_projection_error",
			toolId: "tool:skill.load",
			input: { name: `error:${adversary.text}` },
		});
		expect(load.result.ok).toBe(true);
		expect(resource.result.ok).toBe(true);
		expect(failure.result).toMatchObject({
			ok: false,
			error: { code: "skill_not_found", retryable: false },
		});

		const ids = [load.operation_id, resource.operation_id, failure.operation_id];
		const expectedContentRefs = [
			load.result.contentRefs ?? [],
			resource.result.contentRefs ?? [],
			failure.result.contentRefs ?? [],
		];
		expect(expectedContentRefs.map((refs) => refs.length)).toEqual([1, 1, 0]);
		const currentDetails = await Promise.all(
			ids.map((operationId) => readOperationDetail(context, operationId)),
		);
		const snapshotEventSeq = await readLatestEventSeq(db);
		const fixedDetails = await Promise.all(
			ids.map((operationId) =>
				readOperationDetailAtEventSeq(context, operationId, snapshotEventSeq),
			),
		);
		const storedLocatorBytes = JSON.stringify(
			ids.map((operationId) => ({ operationId, snapshotEventSeq })),
		);
		const fixedBytes = fixedDetails.map((detail) => JSON.stringify(detail));
		const expectedText = materializeUserVisibleToolText(adversary.text);

		for (const detail of [...currentDetails, ...fixedDetails]) {
			expectPublicRuntimeValueAsRecorded(detail, adversary);
			expect(detail).not.toHaveProperty("view.skill.description");
			expect(detail).not.toHaveProperty("view.skill.preview");
			expect(detail).not.toHaveProperty("view.skill.relative_path");
			expect(detail).not.toHaveProperty("view.skill.diagnostic_path");
		}
		for (const detail of fixedDetails) {
			expect(detail).toMatchObject({
				status: "ok",
				view_boundary: { kind: "event_snapshot", event_seq: snapshotEventSeq },
				operation: {
					view_boundary: {
						kind: "event_snapshot",
						event_seq: snapshotEventSeq,
					},
				},
			});
		}

		const [loadDetail, resourceDetail, failureDetail] = currentDetails;
		assertSkillToolDetail(loadDetail, {
			outcome: "success",
			resultOk: true,
			hasStructured: true,
			action: "load",
			expectedNameText: expectedText,
			expectedHash: loadHash,
			contentHash: loadHash,
			skillRevisionId: loadRevisionId,
		});
		assertSkillToolDetail(resourceDetail, {
			outcome: "success",
			resultOk: true,
			hasStructured: true,
			action: "resource_read",
			expectedNameText: expectedText,
			expectedHash: resourceHash,
			contentHash: resourceHash,
			skillRevisionId: resourceSkillRevisionId,
			resourceRevisionId,
			mime: "text/markdown",
			resourceKind: "reference",
			sizeBytes: Buffer.byteLength(adversary.text, "utf8"),
		});
		assertSkillToolDetail(failureDetail, {
			outcome: "failure",
			resultOk: false,
			hasStructured: true,
			action: "load",
			expectedNameText: expectedText,
			expectedErrorText: expectedText,
			errorCode: "skill_not_found",
			retryable: false,
		});
		for (const [detail, execution] of [
			[loadDetail, load],
			[resourceDetail, resource],
		] as const) {
			if (detail?.status !== "ok" || detail.view.kind !== "tool") {
				throw new Error("Expected a public Skill Operation detail.");
			}
			const expectedStructured = materializeUserVisibleToolJson(
				execution.result.structured
			);
			expect(detail.view.structured_value).toEqual(expectedStructured.value);
			expect(detail.view.structured_value_omitted).toBe(true);
			expect(detail.view.structured_value_omitted_chars).toBe(
				expectedStructured.omittedChars,
			);
			expect(detail.view.structured_value_omitted_records).toBe(
				expectedStructured.omittedRecords || undefined,
			);
		}
		if (failureDetail?.status !== "ok" || failureDetail.view.kind !== "tool") {
			throw new Error("Expected a failed public Skill Operation detail.");
		}
		const expectedFailureStructured = materializeUserVisibleToolJson(
			failure.result.structured
		);
		expect(failureDetail.view.structured_value).toEqual(
			expectedFailureStructured.value,
		);
		expect(failureDetail.view.structured_value_omitted_chars).toBe(
			expectedFailureStructured.omittedChars,
		);

		for (const [operationId, detail] of ids.map((id, index) => [
			id,
			currentDetails[index],
		] as const)) {
			const route = await getOperationDetailRoute(context, {
				sessionId: context.sessionId,
				operationId,
			});
			expect(route.http_status).toBe(200);
			expectPublicRuntimeValueAsRecorded(route.body, adversary);
			if (detail?.status !== "ok") throw new Error("Expected current detail.");
			for (const Component of [OperationDetailBody, InlineOperationDetails]) {
				const html = renderToStaticMarkup(createElement(Component, { data: detail }));
				expect(html).toContain(adversary.safeMarker);
				expect(html).toContain('role="status"');
				expectPublicFailureTextAsRecorded(html, adversary);
			}
		}

		prepareFreshOrdinaryTurn(
			db,
			"skill_projection_later_valid_write",
			loadOwner.actorId,
		);
		expect(await readLatestEventSeq(db)).toBeGreaterThan(snapshotEventSeq);
		const storedLocators = JSON.parse(storedLocatorBytes) as Array<{
			operationId: string;
			snapshotEventSeq: number;
		}>;
		for (const [index, locator] of storedLocators.entries()) {
			const fixedAfterLater = await readOperationDetailAtEventSeq(
				context,
				locator.operationId,
				locator.snapshotEventSeq,
			);
			expect(JSON.stringify(fixedAfterLater)).toBe(fixedBytes[index]);
			const advanced = await readOperationDetail(context, locator.operationId);
			expect(advanced).toMatchObject({
				status: "ok",
				content_refs: expectedContentRefs[index],
			});
			expect(JSON.stringify(advanced)).toBe(JSON.stringify(currentDetails[index]));
			expectPublicRuntimeValueAsRecorded(advanced, adversary);
		}

		db = await reopenTempSessionDb(db);
		context = detailContext(db);
		for (const [index, locator] of storedLocators.entries()) {
			const reopenedFixed = await readOperationDetailAtEventSeq(
				context,
				locator.operationId,
				locator.snapshotEventSeq,
			);
			expect(JSON.stringify(reopenedFixed)).toBe(fixedBytes[index]);
			const reopenedCurrent = await readOperationDetail(
				context,
				locator.operationId,
			);
			expect(reopenedCurrent).toMatchObject({
				status: "ok",
				content_refs: expectedContentRefs[index],
			});
			expect(JSON.stringify(reopenedCurrent)).toBe(
				JSON.stringify(currentDetails[index]),
			);
			expectPublicRuntimeValueAsRecorded(reopenedCurrent, adversary);
		}
	});

	it("assembles InputRequest details from the shared-PK Input owner and reports an absent subtype", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const graph = createGraphFixtureBuilder()
			.start("start")
			.inputNode("input", {
				prompt: "Where should this deploy? secret-input-detail-prompt",
				answer_label: "Target",
			})
			.inputNode("input_absent", {
				prompt: "A current fact without the Input subtype",
			})
			.end("end")
			.edge("edge_start_input", "start", "input")
			.edge("edge_input_absent", "input", "input_absent")
			.edge("edge_input_absent_end", "input_absent", "end")
			.build();
		const node = prepareFreshNode(db, {
			suffix: "input_detail",
			graph,
			graphNodeId: "input",
		});
		const request = startInputRequest(db, {
			tool_invocation_id: "input_request_app_detail",
			direct: {
				node_run_id: node.nodeRunId,
				input: {
					prompt: "Where should this deploy? secret-input-detail-prompt",
					answer_label: "Target",
				},
			},
			created_at: at(40),
		});
		expect(request.input_request_id).toBe("input_request_app_detail");
		const pendingEventSeq = await readLatestEventSeq(db);
		const structuredAnswer = {
			deployment: { region: "cn-north", replicas: 2 },
			approved: true,
		};
		expect(
			submitCommand(db, {
				client_command_id: "client_input_detail_answer",
				command_type: "input.answer",
				input_request_id: request.input_request_id,
				answer: structuredAnswer,
				server_ids: {
					command_id: "command_input_detail_answer",
					result_item_id: "result_input_detail_answer",
				},
				now: at(41),
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });

		const detail = await readOperationDetail(context, request.input_request_id);
		expect(detail).toMatchObject({
			status: "ok",
			detail_kind: "input",
			view: {
				kind: "input",
				input_request_id: "input_request_app_detail",
				source_kind: "input_node",
				status: "answered",
				question: "Where should this deploy? secret-input-detail-prompt",
				answer_label: "Target",
				arguments_value: {
					prompt: "Where should this deploy? secret-input-detail-prompt",
					answer_label: "Target",
				},
				answer_present: true,
				answer_value: structuredAnswer,
				answer_command_id: "command_input_detail_answer",
				answer_result_kind: "direct_result",
				flow_run_id: node.flowRunId,
				node_run_id: node.nodeRunId,
				graph_node_id: "input",
			},
		});
		const serialized = JSON.stringify(detail);
		expect(serialized).not.toContain("request_hash");
		expect(serialized).not.toContain("answer_json");
		expect(serialized).not.toContain("input_json");

		await expect(
			readElementPage(context, `input-request:${request.input_request_id}`),
		).resolves.toMatchObject({
			status: "ok",
			page_kind: "input_request",
			page_status: "answered",
			target_ref: {
				kind: "input_request",
				session_id: "session_app_server",
				input_request_id: request.input_request_id,
			},
			body: {
				status: "ok",
				detail_kind: "input",
				view: {
					kind: "input",
					answer_value: structuredAnswer,
					answer_command_id: "command_input_detail_answer",
				},
			},
		});

		await expect(
			readOperationDetailAtEventSeq(
				context,
				request.input_request_id,
				pendingEventSeq,
			),
		).resolves.toMatchObject({
			status: "ok",
			detail_kind: "input",
			view_boundary: { kind: "event_snapshot", event_seq: pendingEventSeq },
			view: {
				kind: "input",
				status: "pending",
				answer_present: false,
			},
		});

		const absentSubtypeNodeId = "node_run_operation_detail_input_absent";
		createNodeRun(db, {
			node_run_id: absentSubtypeNodeId,
			flow_run_id: node.flowRunId,
			graph_node_id: "input_absent",
			status: "ready",
			created_at: at(42),
		});
		startNodeRun(db, absentSubtypeNodeId, at(42));
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_input_without_subtype",
			tool_id: "tool:user.input_request",
			direct: {
				node_run_id: absentSubtypeNodeId,
				input: { prompt: "A current fact without the Input subtype" },
			},
			created_at: at(42),
		});
		// Running means the question must already exist in a current read.
		db.transaction(tx => transitionOperationRunningInTx(tx, "tool_invocation_app_input_without_subtype", at(42)));
		await expect(
			readOperationDetail(context, "tool_invocation_app_input_without_subtype"),
		).resolves.toMatchObject({
			status: "stored_fact_error",
			session_id: "session_app_server",
			operation_id: "tool_invocation_app_input_without_subtype",
			error: {
				code: "operation_stored_fact_invalid",
				message: "Stored operation facts could not be materialized.",
			},
		});
	});

	it("assembles bounded generic Tool detail from the Fresh Tool result facts", async () => {
		const db = await openTempSessionDb();
		const context = detailContext(db);
		const graph = createGraphFixtureBuilder()
			.start("start")
			.toolNode("lookup", {
				tool_name: "tool:custom.lookup",
				input: { query: "alpha" },
			})
			.toolNode("large", {
				tool_name: "tool:custom.large",
				input: { query: "large" },
			})
			.end("end")
			.edge("edge_start_lookup", "start", "lookup")
			.edge("edge_lookup_large", "lookup", "large")
			.edge("edge_large_end", "large", "end")
			.build();
		const lookupNode = prepareFreshNode(db, {
			suffix: "generic_lookup",
			graph,
			graphNodeId: "lookup",
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_generic_tool",
			tool_id: "tool:custom.lookup",
			direct: { node_run_id: lookupNode.nodeRunId, input: { query: "alpha" } },
			created_at: at(50),
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_generic_tool",
			outcome: "success",
			result: { kind: "custom.lookup", count: 1, ref: "item_1" },
			terminal_at: at(51),
		});

		const uiTextSentinel = "GENERIC_TOOL_UI_TEXT_SENTINEL_AFTER_LIMIT";
		const structuredSentinel = "GENERIC_TOOL_STRUCTURED_SENTINEL_AFTER_LIMIT";
		const largeNodeId = "node_run_operation_detail_generic_large";
		createNodeRun(db, {
			node_run_id: largeNodeId,
			flow_run_id: lookupNode.flowRunId,
			graph_node_id: "large",
			status: "ready",
			created_at: at(52),
		});
		startNodeRun(db, largeNodeId, at(52));
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_generic_large_tool",
			tool_id: "tool:custom.large",
			direct: { node_run_id: largeNodeId, input: { query: "large" } },
			created_at: at(52),
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_generic_large_tool",
			outcome: "success",
			result: {
				kind: "custom.large",
				items: Array.from({ length: 400 }, (_, index) => ({
					index,
					body: "y".repeat(32),
				})),
				ui_text: `${"x".repeat(3_000)}${uiTextSentinel}`,
				sentinel: structuredSentinel,
			},
			terminal_at: at(53),
		});

		await expect(
			readOperationDetail(context, "tool_invocation_app_generic_tool"),
		).resolves.toMatchObject({
			status: "ok",
			detail_kind: "tool",
			view: {
				kind: "tool",
				tool_invocation_id: "tool_invocation_app_generic_tool",
				tool_id: "tool:custom.lookup",
				tool_kind: undefined,
				renderer_hint: "generic",
				has_structured: true,
				structured_keys: ["count", "kind", "ref"],
				structured: {
					value_kind: "object",
					key_count: 3,
					keys: ["count", "kind", "ref"],
				},
			},
		});
		const largeDetail = await readOperationDetail(
			context,
			"tool_invocation_app_generic_large_tool",
		);
		expect(largeDetail).toMatchObject({
			status: "ok",
			detail_kind: "tool",
			view: {
				kind: "tool",
				tool_invocation_id: "tool_invocation_app_generic_large_tool",
				tool_id: "tool:custom.large",
				renderer_hint: "generic",
				has_structured: true,
				structured_keys: ["items", "kind", "sentinel", "ui_text"],
				structured_value_omitted: true,
			},
		});
		const serializedLargeDetail = JSON.stringify(largeDetail);
		expect(serializedLargeDetail).toContain(uiTextSentinel);
		expect(serializedLargeDetail).toContain(structuredSentinel);
		expect(serializedLargeDetail).not.toContain("structured_json");
	});

	it("keeps ordinary detail reads on Fresh facts rather than projection health or Event replay", async () => {
		const db = await openTempSessionDb();
		const graph = createGraphFixtureBuilder()
			.start("start")
			.toolNode("lookup", {
				tool_name: "tool:custom.lookup",
				input: { query: "normalized" },
			})
			.end("end")
			.edge("edge_start_lookup", "start", "lookup")
			.edge("edge_lookup_end", "lookup", "end")
			.build();
		const node = prepareFreshNode(db, {
			suffix: "no_projection_or_event",
			graph,
			graphNodeId: "lookup",
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_no_projection_or_event",
			tool_id: "tool:custom.lookup",
			direct: {
				node_run_id: node.nodeRunId,
				input: { query: "normalized" },
			},
			created_at: at(60),
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_invocation_app_no_projection_or_event",
			outcome: "success",
			result: { answer: "Fresh fact result" },
			terminal_at: at(61),
		});

		const observedSql: string[] = [];
		const guardedDb = new Proxy(db, {
			get(target, property, receiver) {
				if (property !== "sqlite")
					return Reflect.get(target, property, receiver);
				return new Proxy(target.sqlite, {
					get(sqlite, sqliteProperty, sqliteReceiver) {
						if (sqliteProperty !== "prepare") {
							return Reflect.get(sqlite, sqliteProperty, sqliteReceiver);
						}
						return (sql: string, params?: SqliteParams) => {
							observedSql.push(sql);
							expect(sql).not.toMatch(/\bprojection_health\b/i);
							expect(sql).not.toMatch(/\b(?:from|join)\s+events\b/i);
							return target.sqlite.prepare(sql, params);
						};
					},
				});
			},
		}) as SessionDbHandle;

		await expect(
			readOperationDetail(
				detailContext(guardedDb),
				"tool_invocation_app_no_projection_or_event",
			),
		).resolves.toMatchObject({
			status: "ok",
			detail_kind: "tool",
			view: { tool_id: "tool:custom.lookup" },
		});
		// Beyond the Fresh facts, only the launcher lookup (its Turn, node and Graph names) reads SQL.
		// Include the existing launcher JOINs/subqueries, which the old primary-FROM check skipped.
		const allowedTables = new Set([
			"tool_invocations", "node_runs", "graph_snapshots", "turns",
			"model_calls", "shell_processes", "flow_runs",
		]);
		const physicalTables = new Set((db.sqlite.prepare(
			"SELECT name FROM sqlite_master WHERE type='table'",
		).all() as Array<{ name: string }>).map(({ name }) => name.toLowerCase()));
		expect(observedSql.length).toBeGreaterThan(0);
		for (const sql of observedSql) {
			// Ignore string/comment contents and CTE references absent from the physical catalog.
			const query = sql.replace(/'(?:''|[^'])*'|--[^\r\n]*|\/\*[\s\S]*?\*\//gu, " ");
			const tables = [...query.matchAll(/\b(?:from|join)\s+(?:(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-z_]\w*)\s*\.\s*)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-z_]\w*))/giu)]
				.map((match) => (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").toLowerCase())
				.filter((table) => physicalTables.has(table));
			expect(tables.length).toBeGreaterThan(0);
			expect(tables.filter((table) => !allowedTables.has(table))).toEqual([]);
		}
	});
});

function assertBoundedFailureFields(
	detail: unknown,
	paths: readonly string[],
): void {
	if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
		throw new Error("Expected an Operation detail object.");
	}
	const view = (detail as Record<string, unknown>).view;
	if (!view || typeof view !== "object" || Array.isArray(view)) {
		throw new Error("Expected an Operation detail view.");
	}
	for (const path of paths) {
		const segments = path.split(".");
		const leaf = segments.pop();
		if (!leaf) throw new Error(`Invalid failure field path ${path}.`);
		let parent: unknown = view;
		for (const segment of segments) {
			parent =
				parent && typeof parent === "object" && !Array.isArray(parent)
					? (parent as Record<string, unknown>)[segment]
					: undefined;
		}
		if (!parent || typeof parent !== "object" || Array.isArray(parent)) {
			throw new Error(`Missing failure field parent ${path}.`);
		}
		const record = parent as Record<string, unknown>;
		const value = record[leaf];
		expect(typeof value, path).toBe("string");
		expect((value as string).length, path).toBeLessThanOrEqual(
			USER_VISIBLE_RUNTIME_TEXT_MAX_CHARS,
		);
		expect(record[`${leaf}_omitted`], path).toBe(true);
		expect(record[`${leaf}_omitted_chars`], path).toEqual(expect.any(Number));
		expect(record[`${leaf}_omitted_chars`], path).toBeGreaterThan(0);
	}
}

async function executeModelOriginTool(
	db: SessionDbHandle,
	owner: { actorId: string; conversationId: string; turnId: string },
	service: ToolInvocationService,
	input: { suffix: string; toolId: string; input: JsonValue },
) {
	const modelCallId = `model_call_${input.suffix}`;
	const modelToolCallId = `model_tool_call_${input.suffix}`;
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turnId,
		provider_id: "fake",
		model_id: "skill-public-projection-fixture",
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_id: `item_${input.suffix}`,
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: modelToolCallId,
					tool_id: input.toolId,
					arguments_json: input.input,
				},
			},
		],
		stop_reason: "tool_calls",
	});
	return service.execute({
		tool_id: input.toolId,
		input: input.input,
		surface: "captain_agent_tool_call",
		tool_invocation_id: `tool_invocation_${input.suffix}`,
		operation_id: `tool_invocation_${input.suffix}`,
		model_tool_call_id: modelToolCallId,
		provenance: {
			session_id: db.session.session_id,
			actor_id: owner.actorId,
			conversation_id: owner.conversationId,
			turn_id: owner.turnId,
			model_call_id: modelCallId,
		},
	});
}

function withSafeFixtureArtifact(
	handler: AnyToolHandler,
	value: string,
): AnyToolHandler {
	return {
		...handler,
		async execute(input, context) {
			const result = await handler.execute(input, context);
			if (!result.ok) return result;
			const artifactId = await context.writeArtifact?.({
				role: "tool.result.artifact",
				value,
				mime: "text/plain",
			});
			if (!artifactId) {
				throw new Error("Expected production Tool Artifact persistence.");
			}
			return { ...result, contentRefs: [artifactId] };
		},
	};
}

function assertSkillToolDetail(
	detail: Awaited<ReturnType<typeof readOperationDetail>> | undefined,
	input: {
		outcome: "success" | "failure";
		resultOk?: boolean;
		hasStructured: boolean;
		action: "load" | "resource_read";
		expectedNameText: ReturnType<typeof materializeUserVisibleToolText>;
		expectedErrorText?: ReturnType<typeof materializeUserVisibleToolText>;
		expectedHash?: string;
		contentHash?: string;
		skillRevisionId?: string;
		resourceRevisionId?: string;
		resourceKind?: "reference" | "asset";
		sizeBytes?: number;
		mime?: string;
		errorCode?: string;
		retryable?: boolean;
	},
): void {
	if (detail?.status !== "ok" || detail.view.kind !== "tool") {
		throw new Error("Expected a public Skill Tool detail.");
	}
	expect(detail.view).toMatchObject({
		tool_id:
			input.action === "load"
				? "tool:skill.load"
				: "tool:skill.resource.read",
		renderer_hint: "skill",
		operation_status: "finished",
		outcome: input.outcome,
		has_structured: input.hasStructured,
		...(input.resultOk === undefined ? {} : { result_ok: input.resultOk }),
		skill: {
			skill_action: input.action,
			skill_name: input.expectedNameText.text,
			skill_name_omitted: true,
			skill_name_omitted_chars: input.expectedNameText.omittedChars,
			expected_content_hash: input.expectedHash,
			content_hash: input.contentHash,
			skill_revision_id: input.skillRevisionId,
			skill_resource_revision_id: input.resourceRevisionId,
			resource_kind: input.resourceKind,
			size_bytes: input.sizeBytes,
			mime: input.mime,
			error_code: input.errorCode,
			retryable: input.retryable,
		},
	});
	if (input.errorCode) {
		const expectedErrorText = input.expectedErrorText;
		if (!expectedErrorText) throw new Error("Expected safe Skill error text.");
		expect(detail.view.error).toMatchObject({
			code: input.errorCode,
			message: expectedErrorText.text,
			message_omitted: true,
			message_omitted_chars: expectedErrorText.omittedChars,
			retryable: input.retryable,
		});
		expect(detail.view.skill).toMatchObject({
			error_message: expectedErrorText.text,
			error_message_omitted: true,
			error_message_omitted_chars: expectedErrorText.omittedChars,
		});
	}
}

function detailContext(db: SessionDbHandle): AppServerContext {
	return {
		sessionId: "session_app_server",
		db,
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
	};
}

function prepareFreshCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
): { actorId: string; conversationId: string; turnId: string } {
	const actorId = `actor_operation_detail_${suffix}`;
	const conversationId = `conversation_operation_detail_${suffix}`;
	const turnId = `turn_operation_detail_${suffix}`;
	createActorConversation(db, {
		actor_id: actorId,
		actor_kind: "captain",
		conversation_id: conversationId,
		created_at: at(1),
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_operation_detail_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Fresh operation detail fixture.",
			created_at: at(2),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			actor_id: actorId,
			created_at: at(3),
		});
	});
	startTurn(db, turnId, at(4));
	return { actorId, conversationId, turnId };
}

function prepareFreshOrdinaryTurn(
	db: SessionDbHandle,
	suffix: string,
	parentActorId: string,
): { actorId: string; conversationId: string; turnId: string } {
	const actorId = `actor_operation_detail_${suffix}`;
	const conversationId = `conversation_operation_detail_${suffix}`;
	const turnId = `turn_operation_detail_${suffix}`;
	createActorConversation(db, {
		actor_id: actorId,
		actor_kind: "ordinary",
		parent_actor_id: parentActorId,
		conversation_id: conversationId,
		created_at: at(1),
	});
	db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_operation_detail_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: "Fresh operation detail fixture.",
			created_at: at(2),
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: item.item_id,
			actor_id: actorId,
			created_at: at(3),
		});
	});
	startTurn(db, turnId, at(4));
	return { actorId, conversationId, turnId };
}

function prepareFreshNode(
	db: SessionDbHandle,
	input: {
		suffix: string;
		graph: ReturnType<ReturnType<typeof createGraphFixtureBuilder>["build"]>;
		graphNodeId: string;
	},
): { graphSnapshotId: string; flowRunId: string; nodeRunId: string } {
	const graphSnapshotId = `snapshot_operation_detail_${input.suffix}`;
	const flowRunId = `flow_run_operation_detail_${input.suffix}`;
	const nodeRunId = `node_run_operation_detail_${input.suffix}`;
	createGraphWithSnapshot(db, {
		graph_id: `graph_operation_detail_${input.suffix}`,
		graph_snapshot_id: graphSnapshotId,
		graph_json: graphSnapshotDocument(input.graph),
		created_at: at(5),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graphSnapshotId,
		created_at: at(6),
	});
	markFlowRunRunning(db, flowRunId, at(7));
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: input.graphNodeId,
		status: "ready",
		created_at: at(8),
	});
	startNodeRun(db, nodeRunId, at(9));
	return { graphSnapshotId, flowRunId: flowRunId, nodeRunId };
}

function at(second: number): string {
	return `2026-05-16T01:00:${String(second).padStart(2, "0")}.000Z`;
}
