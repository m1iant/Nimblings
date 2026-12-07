import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import { wakeModelRetries, type ModelStreamEvent } from "../../../../../model";
import { createGraphWithSnapshot } from "../../../../../storage";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import {
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	admitSteer,
	SteerAdapter,
} from "../../../../support/fixtures/steerRuntime.support";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { noHostProcesses } from "../../../../support/harnesses/flowHarness";
import { testTime } from "../../../../support/common/testTime";

describe("live AINode model reconnect", () => {
	it.each([false, true])(
		"keeps the accepted Turn, consumes Guide once, and never repeats a completed local read (Teammate=%s)",
		async (teammate) => {
			const db = await openTempSessionDb(`model-reconnect-${teammate}`);
			const path = join(db.session.project_root, "reconnect.txt");
			writeFileSync(path, "Already read before the network failed.");
			let reads = 0;
			const adapter = new SteerAdapter(
				async function* (ignoredInput, ordinal): AsyncIterable<ModelStreamEvent> {
					if (ordinal === 1) {
						yield {
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "read_once",
								tool_id: "tool:reconnect.read",
								arguments_json: {},
							},
						};
						yield {
							kind: "completed",
							response: { status: "completed", stop_reason: "tool_calls" },
						};
						return;
					}
					if (ordinal <= 3) {
						yield {
							kind: "failed",
							error: {
								code: "provider_unavailable",
								message: "Connection interrupted",
								retryable: true,
							},
						};
						return;
					}
					yield {
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "finish",
							tool_id: "tool:ai_node.complete",
							arguments_json: {
								text: "Recovered with the correction.",
							},
						},
					};
					yield {
						kind: "completed",
						response: { status: "completed", stop_reason: "tool_calls" },
					};
				},
			);
			const draft = createGraphFixtureBuilder({
				contract: {
					teammate_refs: teammate
						? [{ teammateId: "reconnect_reader" }]
						: [],
				},
			})
				.start("start")
				.aiNode("ai", {
					context_mode: "fresh",
					initial_prompt: "Read once and finish",
					...(teammate
						? { teammate_ref: { teammateId: "reconnect_reader" } }
						: {}),
				})
				.end("end")
				.edge("in", "start", "ai")
				.edge("out", "ai", "end")
				.build();
			createGraphWithSnapshot(db, {
				graph_id: "graph_reconnect",
				graph_snapshot_id: "snapshot_reconnect",
				graph_json: graphSnapshotDocument(draft),
			});
			const runtime = createAINodeExecutionServices({ teammateIdleRuntime: noHostProcesses,
				db,
				ids: createDeterministicIdSource("reconnect"),
				model: { provider_id: adapter.id, model_id: "image-model" },
				adapter,
				...(teammate
					? {
							teammateRegistry: teammateRegistryFor(
								teammateDefinition("reconnect_reader", "Reader"),
							),
						}
					: {}),
				extraCapabilities: [
					{
						capability_id: "runtime.reconnect.read",
						phase: "phase2",
						handlers: [
							{
								spec: {
									tool_id: "tool:reconnect.read",
									display_name: "Read",
									description: "Read the owned fixture",
									input_schema: { type: "object", additionalProperties: false },
									kind: "builtin",
									mutating: false,
									spec_hash: "reconnect_v1",
									source: { component: "tools", ref: "reconnect.read" },
									annotations: { read_only: true, mutating: false },
								},
								execute() {
									reads++;
									return {
										ok: true,
										summary: "Read complete",
										modelText: readFileSync(path, "utf8"),
									};
								},
							},
						],
					},
				],
			});
			const started = await runtime.flowRunService.startGraphVersionRun({
				graphId: "graph_reconnect",
				graphVersionId: "snapshot_reconnect",
				clientCommandId: "run",
				requestedBy: { actorId: "actor_captain" },
			});
			const run = runtime.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});
			try {
				await expect.poll(() => adapter.requests.length).toBe(2);
				const turnId = adapter.requests[0]?.provenance.turn_id;
				if (!turnId) throw new Error("Missing actual Turn");
				await expect
					.poll(() => readTurnModelRetryStateSync(db, turnId)?.phase)
					.toBe("waiting");
				const tools = db.sqlite
					.prepare(
						"SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_id='tool:reconnect.read'",
					)
					.all();
				expect(reads).toBe(1);
				expect(tools).toHaveLength(1);
				expect(
					db.sqlite
						.prepare("SELECT status FROM turns WHERE turn_id=?")
						.get(turnId),
				).toEqual({ status: "running" });
				const guide = admitSteer(
					db,
					turnId,
					"network_guide",
					"Use the existing read and the corrected requirement.",
				);
				wakeModelRetries({ turn_id: turnId }, "manual");
				await expect
					.poll(() => readTurnModelRetryStateSync(db, turnId))
					.toMatchObject({ phase: "waiting", attempts_started: 2 });
				for (let i = 0; i < 5; i++)
					wakeModelRetries({ turn_id: turnId }, "online");
				expect((await run).result).toMatchObject({
					kind: "terminal",
					status: "succeeded",
				});
				expect(adapter.requests).toHaveLength(4);
				for (const request of adapter.requests.slice(2)) {
					expect(request.provenance.turn_id).toBe(turnId);
					expect(
						request.input.filter(
							(item) => item.provenance?.ref === guide.input_item_id,
						),
					).toHaveLength(1);
					expect(request.input.map((item) => item.text).join("\n")).toContain(
						"Already read before the network failed.",
					);
				}
				expect(reads).toBe(1);
				expect(
					db.sqlite
						.prepare(
							"SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_id='tool:reconnect.read'",
						)
						.all(),
				).toEqual(tools);
				expect(readTurnSteersSync(db, turnId)).toMatchObject([
					{ status: "applied" },
				]);
				expect(
					db.sqlite
						.prepare(
							"SELECT COUNT(*) AS count FROM events WHERE event_type='steer.applied'",
						)
						.get(),
				).toEqual({ count: 1 });
				expect(readTurnModelRetryStateSync(db, turnId)).toMatchObject({
					phase: "closed",
					close_reason: "succeeded",
					attempts_started: 3,
				});
			} finally {
				await runtime.executionControlService.cancelFlowRun({
					flowRunId: started.flowRunId,
					clientCommandId: "cleanup_stop",
					requestedBy: { actorId: "actor_captain" },
				});
				await run;
				await runtime.agentRuntime.stop({ timeoutMs: 5000 });
			}
		},
		testTime(15000),
	);
});
