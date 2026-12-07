import { checkGuideReentry } from "../../../../support/fixtures/server/guideReentryEquivalence.support";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyHostModelLimits } from "../../../../../core";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import { estimateModelRequestInputTokens } from "../../../../../modelContext";
import { postSessionStopRoute } from "../../../../../server";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../../config";
import { readTurnSteersSync } from "../../../../../storage/conversations/turnSteerState";
import { submitTurnSteerActionCommand } from "../../../../../storage/conversations/turnSteerFactOwner";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import { wakeModelRetries } from "../../../../../model";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateOwner, guideTeammate, STEER_TEAMMATE, steerTeammate, withRunningSteerTeammate } from "../../../../support/fixtures/server/agentTurnSteer.support";
import { heldQueueControl, heldSessionControl } from "../../../../support/fixtures/server/interruptHeldNotice.support";
import { resumeRecoveredCaptainAndAgentWork } from "../../../../../server/bootstrap/start";
import { postTurnSteerRoute } from "../../../../../server/conversations/steerCommandHandlers";
import { ORDERED_INPUT_PNG, stageOrderedInputFixture } from "../../../../support/fixtures/orderedInput.support";
import { COMPACTION_GUIDE, CORRECTED_ANSWER, expectGuideOnlyOnOrdinaryRequest, isGuideCompaction, withLateGuideCompaction } from "../../../../support/fixtures/server/guideCompaction.support";

afterEach(() => applyHostModelLimits(undefined));

describe("Normalized Teammate Guide execution", () => {
	it.each([1, 2].flatMap(guides => (["reply", "tool", "tool and compaction"] as const).map(mode => ({ guides, mode }))))(
		"compares Agent Guide reentry with a fresh same-path database image ($guides Guides, $mode)", async ({ guides, mode }) => {
			await checkGuideReentry("Agent", guides, mode);
		});

	it("keeps Agent Guide out of compaction and applies it at the first ordinary request", async () => {
		await withLateGuideCompaction("Agent", expectGuideOnlyOnOrdinaryRequest);
	});

	it.each([false, true])("does not replay an old Agent answer after a late Guide (before reply=%s)", async beforeReply => {
		await withLateGuideCompaction("Agent", ({ db, requests, guide, completions }) => {
			const compactAt = requests.findIndex(isGuideCompaction);
			expect(compactAt).toBeGreaterThan(0);
			const next = requests.slice(compactAt + 1).find(request => !isGuideCompaction(request));
			expect(next, "the late Guide requires a real ordinary request after compaction").toBeDefined();
			expect(next!.input.filter(item => item.provenance?.ref === guide.input_item_id)).toHaveLength(1);
			expect(next!.input.find(item => item.provenance?.ref === guide.input_item_id)?.text).toContain(COMPACTION_GUIDE);
			expect(completions.at(-1)?.assistant?.text).toBe(CORRECTED_ANSWER);
			expect(guide.status).toBe("applied");
			expect(db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:file.read'").get()).toEqual({ n: 1 });
		}, 20, beforeReply);
	});
	it("settles the old answer when compaction spends the final allowed call, leaving Guide to retarget", async () => {
		await withLateGuideCompaction("Agent", ({ db, turnId, guide, requests, compactions, completions }) => {
			expect(compactions).toHaveLength(1);
			expect(compactions[0]!.guideStatus).toBe("pending");
			expect(requests).toHaveLength(3);
			expect(guide.status).toBe("needs_retarget");
			expect(guide.application).toBeUndefined();
			expect(completions.at(-1)).toMatchObject({ status: "completed", steer_budget_exhausted: true });
			expect(completions.at(-1)?.assistant?.text).toBe("OLD_FINAL_61".repeat(12_000));
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "completed" });
		}, 3);
	});

	it("keeps the original ordered text and images of Teammate Guide in its actual next request and later history", async () => {
		await withRunningSteerTeammate("teammate-guide-images", async (world, first, release) => {
			const content = await stageOrderedInputFixture(world.db);
			const response = postTurnSteerRoute(world.context, { sessionId: world.context.sessionId, conversationId: teammateOwner(world).conversationId }, {
				client_command_id: "image-guide", payload: { expected_turn_id: first.turnId, input_content: content, requested_by: { actor_id: "actor_captain" } },
			});
			expect(response.body.status).toBe("accepted");
			const guide = readTurnSteersSync(world.db, first.turnId!)[0]!;
			release(); await world.waitForAgentsIdle();
			const item = world.model.requests[1]!.request.input.find(item => item.provenance?.ref === guide.input_item_id)!;
			expect(item.content?.map(part => part.type)).toEqual(["text", "image", "text", "image"]);
			expect(item.content?.filter(part => part.type === "image").map(part => part.detail)).toEqual(["low", "high"]);
			expect(world.model.images[1]).toEqual([ORDERED_INPUT_PNG.toString("base64"), ORDERED_INPUT_PNG.toString("base64")]);
			await world.sendTeammate(STEER_TEAMMATE, "AFTER IMAGE GUIDE"); await world.waitForAgentsIdle();
			expect(world.model.requests.at(-1)!.request.input.find(item => item.provenance?.ref === guide.input_item_id)?.content).toEqual(item.content);
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: 1 });
		}, { imageInput: true });
	});
	it("keeps ordered Guide text after this round's output, cancels one, and applies each once across later requests", async () => {
		await withRunningSteerTeammate("teammate-guide-order", async (world, first, release) => {
			const a = guideTeammate(world, first, "FIRST GUIDE");
			const b = guideTeammate(world, first, "CANCELLED GUIDE");
			const c = guideTeammate(world, first, "LAST GUIDE");
			expect(submitTurnSteerActionCommand(world.db, { command_type: "steer.cancel", client_command_id: "cancel-middle", conversation_id: teammateOwner(world).conversationId, steer_command_id: b.steer_command_id, now: world.now() }).kind).toBe("accepted");
			release(); await world.waitForAgentsIdle();
			expect(world.model.requests).toHaveLength(2);
			const next = world.model.requests[1]!.request.input;
			expect(next.findIndex(item => item.text === "ANSWER-1")).toBeLessThan(next.findIndex(item => item.provenance?.ref === a.input_item_id));
			expect(next.findIndex(item => item.provenance?.ref === a.input_item_id)).toBeLessThan(next.findIndex(item => item.provenance?.ref === c.input_item_id));
			expect(next.filter(item => item.provenance?.ref === a.input_item_id)).toHaveLength(1);
			expect(JSON.stringify(next)).not.toContain("CANCELLED GUIDE");
			expect(readTurnSteersSync(world.db, first.turnId!).map(row => row.status)).toEqual(["applied", "cancelled", "applied"]);
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='steer.applied'").get()).toEqual({ count: 2 });
			await world.sendTeammate(STEER_TEAMMATE, "LATER TURN"); await world.waitForAgentsIdle();
			expect(world.model.requests.at(-1)!.request.input.filter(item => item.provenance?.ref === a.input_item_id)).toHaveLength(1);
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='steer.applied'").get()).toEqual({ count: 2 });
		});
	});

	it("returns the existing answer at the Teammate call budget and leaves the unconsumed Guide available to retarget", async () => {
		await withRunningSteerTeammate("teammate-guide-budget", async (world, first, release) => {
			guideTeammate(world, first, "AFTER LAST CALL"); release(); await world.waitForAgentsIdle();
			expect(world.model.requests).toHaveLength(1);
			expect((await world.turns(teammateOwner(world).conversationId))[0]!.status).toBe("completed");
			expect(world.db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'").all(first.turnId!)).toEqual([{ text_body: "ANSWER-1" }]);
			expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget");
			const guide = readTurnSteersSync(world.db, first.turnId!)[0]!;
			await heldQueueControl(world, teammateOwner(world).conversationId, "hold");
			const retry = { command_type: "steer.retarget_as_queue" as const, client_command_id: "budget-retarget", conversation_id: teammateOwner(world).conversationId, steer_command_id: guide.steer_command_id, now: world.now() };
			const sent = submitTurnSteerActionCommand(world.db, retry);
			expect(sent.kind).toBe("accepted");
			if (sent.kind !== "accepted") throw new Error("Retarget failed");
			expect(sent.command.input_item_id).toBe(guide.input_item_id);
			expect(submitTurnSteerActionCommand(world.db, retry).kind).toBe("idempotent");
			await world.context.agentRuntime!.drainReadyTurns(); expect(world.model.requests).toHaveLength(1);
			await heldQueueControl(world, teammateOwner(world).conversationId, "release"); await world.waitForAgentsIdle();
			expect(world.model.requests).toHaveLength(2);
			expect(world.model.requests[1]!.request.input.filter(item => item.provenance?.ref === guide.input_item_id && item.text === "AFTER LAST CALL")).toHaveLength(1);
		}, { teammates: [steerTeammate(1)] });
	});

	it.each(["foreground", "background"] as const)("returns the existing %s child answer to Captain when the Guide call budget is exhausted", async mode => {
		let spawned = false;
		await withAsyncKeepWorld({ tag: `teammate-guide-budget-${mode}`, teammates: [steerTeammate(1)], script: call => {
			if (call.actorId === "actor_captain") {
				if (spawned) return { text: "CAPTAIN ACK" };
				spawned = true;
				return { tools: [{ tool_call_id: "spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD TASK", mode, target: { kind: "teammate", teammate_id: STEER_TEAMMATE } } }] };
			}
			return { text: "COMPLETED CHILD ANSWER" };
		} }, async world => {
			const held = world.model.holdRequest(call => call.actorId !== "actor_captain");
			const running = world.sendCaptain("DELEGATE WITH ONE CALL");
			try {
				const first = await held.entered;
				guideTeammate(world, first, "GUIDE AFTER LAST CHILD CALL");
				held.release(); await running; await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(world.model.requests.filter(call => call.turnId === first.turnId)).toHaveLength(1);
				expect((await world.turns(teammateOwner(world).conversationId))[0]!.status).toBe("completed");
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("needs_retarget");
				const received = world.model.requests.filter(call => call.actorId === "actor_captain" && call.index > first.index).map(call => JSON.stringify(call.request.input)).join("\n");
				expect(received).toContain("COMPLETED CHILD ANSWER");
				expect(received).not.toContain("agent_max_turns_exceeded");
			} finally { held.release(); await running; }
		});
	});

	it.each([false, true])("rebuilds a cancelled first-start selection without dispatching its stale Guide (stop=%s)", async stop => {
		const allocation = steerGate(), selected = steerGate(); let intercept = true;
		await withRunningSteerTeammate(`teammate-guide-start-${stop}`, async (world, first, release) => {
			const guide = guideTeammate(world, first, "SELECT THEN CANCEL"); release();
			await selected.promise;
			if (stop) await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, { client_command_id: "stop-selected", payload: { requested_by: { actor_id: "actor_captain" } } });
			else expect(submitTurnSteerActionCommand(world.db, { command_type: "steer.cancel", client_command_id: "cancel-selected", conversation_id: teammateOwner(world).conversationId, steer_command_id: guide.steer_command_id, now: world.now() }).kind).toBe("accepted");
			allocation.release(); await world.waitForAgentsIdle();
			// Acceptance fences the older answer even when that Guide is later cancelled.
			// The stale selected request is never sent; the ordinary rebuild may answer.
			expect(world.model.requests).toHaveLength(stop ? 1 : 2);
			expect(world.model.requests.slice(1).some(call => call.request.input.some(item => item.text === "SELECT THEN CANCEL"))).toBe(false);
			expect((await world.turns(teammateOwner(world).conversationId))[0]!.status).toBe(stop ? "cancelled" : "completed");
		}, { contextOptions: { modelCallPersistenceDecorator: base => ({ ...base,
			allocateIds: async input => { if (intercept && input.request.input.some(item => item.text === "SELECT THEN CANCEL")) { intercept = false; selected.release(); await allocation.promise; } return base.allocateIds(input); },
			appendEvent: event => base.appendEvent(event), writeArtifact: input => base.writeArtifact(input),
		}) } }).finally(() => { allocation.release(); selected.release(); });
	});

	it("rebuilds a network retry with the newly accepted Guide, preserving the original application event", async () => {
		await withRunningSteerTeammate("teammate-guide-retry", async (world, first, release) => {
			const old = guideTeammate(world, first, "BEFORE RETRY"); release();
			await expect.poll(() => readTurnModelRetryStateSync(world.db, first.turnId!)?.phase).toBe("waiting");
			guideTeammate(world, first, "DURING RETRY");
			wakeModelRetries({ turn_id: first.turnId! }, "manual"); await world.waitForAgentsIdle();
			expect(world.model.requests).toHaveLength(3);
			for (const text of ["BEFORE RETRY", "DURING RETRY"]) expect(world.model.requests[2]!.request.input.filter(item => item.text === text)).toHaveLength(1);
			expect(readTurnSteersSync(world.db, first.turnId!).find(row => row.steer_command_id === old.steer_command_id)!.application?.model_call_id).toBeTruthy();
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS count FROM events WHERE event_type='steer.applied'").get()).toEqual({ count: 2 });
		}, { script: call => call.turnRequest === 2 ? { events: [{ kind: "failed", error: { code: "provider_unavailable", message: "retry manually", retryable: true } }] } : { text: `ANSWER-${call.turnRequest}` },
			contextOptions: { modelRuntimeConfig: { ...resolveDefaultProductModelRuntimeConfig(), providers: {}, retry: { policy: { base_delay_ms: 60_000, max_delay_ms: 60_000 } } } } });
	});

	it.each(["text", "tools"] as const)("recovers a durable %s answer from an in-flight database copy before consuming Guide", async answer => {
		await withRunningSteerTeammate(`teammate-guide-durable-${answer}`, async (world, first, release) => {
			guideTeammate(world, first, "AFTER DURABLE TOOL");
			await heldSessionControl(world, "pause"); release();
			await expect.poll(() => world.db.sqlite.prepare("SELECT count(*) AS n FROM model_calls m JOIN operations o ON o.operation_id=m.model_call_id WHERE m.turn_id=? AND o.outcome='success'").get(first.turnId!)).toEqual({ n: 1 });
			expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:shell.exec'").get()).toEqual({ n: 0 });
			const copy = await world.snapshotAndRecover(() => ({ text: "RECOVERED GUIDED ANSWER" }));
			expect(copy.recovery!.agentTurnIds).toContain(first.turnId!);
			await heldSessionControl(copy, "continue");
			await resumeRecoveredCaptainAndAgentWork(copy.context, copy.recovery); await copy.waitForAgentsIdle();
			expect(copy.model.requests).toHaveLength(1);
			expect(copy.model.requests[0]!.request.input.filter(item => item.text === "AFTER DURABLE TOOL")).toHaveLength(1);
			expect(copy.db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:shell.exec'").get()).toEqual({ n: answer === "tools" ? 1 : 0 });
			expect((await copy.turns(teammateOwner(copy).conversationId))[0]!.status).toBe("completed");
			await heldSessionControl(world, "continue"); await world.waitForAgentsIdle();
			expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM tool_invocations WHERE tool_id='tool:shell.exec'").get()).toEqual({ n: answer === "tools" ? 1 : 0 });
			expect(world.model.requests).toHaveLength(2);
			expect(world.model.requests[1]!.request.input.filter(item => item.text === "AFTER DURABLE TOOL")).toHaveLength(1);
		}, { script: call => call.turnRequest === 1 && answer === "tools" ? { tools: [{ tool_call_id: "durable", tool_id: "tool:shell.exec", arguments_json: { command: "printf DURABLE-TOOL" } }] } : { text: "DONE" } });
	});

	it.each(["threshold", "budget", "provider"] as const)("ignores a stale %s compaction Guide selection and keeps guidance for ordinary work", async path => {
		const model = `teammate-guide-compact-${path}`;
		let normal = 0, allocations = 0, installed = false;
		let currentWorld: Parameters<Parameters<typeof withAsyncKeepWorld>[1]>[0];
		await withAsyncKeepWorld({ tag: model, teammates: [{ ...steerTeammate(), model, prompt: path === "budget" ? "Reference clause. ".repeat(12_000) : "Reviewer" }],
			contextOptions: { modelCallPersistenceDecorator: base => ({ ...base,
				allocateIds: async input => {
					if (input.request.input.some(item => item.provenance?.ref === "context-compaction-request")) {
						allocations++;
						if (!installed) {
							installed = true;
							const selected = readTurnSteersSync(currentWorld.db, currentWorld.model.requests.at(-1)!.turnId!)[0]!;
							// Change the normal request's selected Guide while the summary is
							// allocating. It must neither carry nor apply that selection.
							if (path !== "provider") expect(submitTurnSteerActionCommand(currentWorld.db, { command_type: "steer.cancel", client_command_id: "cancel-compaction-selection", conversation_id: teammateOwner(currentWorld).conversationId, steer_command_id: selected.steer_command_id, now: currentWorld.now() }).kind).toBe("accepted");
							guideTeammate(currentWorld, currentWorld.model.requests.at(-1)!, "GUIDE DURING COMPACTION");
						}
					}
					return base.allocateIds(input);
				}, appendEvent: event => base.appendEvent(event), writeArtifact: input => base.writeArtifact(input),
			}) }, script: call => {
				if (call.request.input.some(item => item.provenance?.ref === "context-compaction-request")) return { text: "CHECKPOINT BEFORE GUIDE" };
				normal++;
				if (normal === 2) guideTeammate(currentWorld, call, "CANCELLED COMPACTION SELECTION");
				if (normal === 2 && path !== "provider") {
					const window = path === "budget" ? estimateModelRequestInputTokens(buildContextCompactionRequestFrom(call.request)) + 128 + 256 : 100_000;
					applyHostModelLimits({ [model]: { context_window: window, usable_percent: 100, max_output_tokens: 128, compact_percent: path === "threshold" ? 2 : 99 } });
				}
				// One 8019-byte write (dd with a larger block) instead of printf's buffered
				// writes, so the console sees one chunk and byte-equal evidence traces stay stable.
				if (normal <= 2) return { tools: [{ tool_call_id: `seed_${normal}`, tool_id: "tool:shell.exec", arguments_json: { command: "dd if=compaction-history.txt bs=16384 2>/dev/null" } }] };
				if (path === "provider" && normal === 3) return { fail: { code: "provider_context_length", message: "Compact the actual request" } };
				return { text: "DONE AFTER CHECKPOINT" };
			} }, async world => {
			currentWorld = world;
			writeFileSync(join(world.db.session.project_root, "compaction-history.txt"), `COMPACTION-HISTORY-${"42".padStart(8000, "0")}`);
			await world.sendTeammate(STEER_TEAMMATE, "COMPACTION ORIGINAL"); await world.waitForAgentsIdle();
			expect((await world.turns(teammateOwner(world).conversationId))[0]!.status).toBe("completed");
			expect(allocations).toBe(1);
			const calls = world.model.requests.filter(call => call.request.input.some(item => item.provenance?.ref === "context-compaction-request"));
			expect(calls).toHaveLength(1);
			expect(calls[0]!.request.input.filter(item => item.text === "GUIDE DURING COMPACTION")).toHaveLength(0);
			expect(world.model.requests.at(-1)!.request.input.some(item => item.text.includes("CHECKPOINT BEFORE GUIDE"))).toBe(true);
			expect(world.model.requests.at(-1)!.request.input.filter(item => item.text === "GUIDE DURING COMPACTION")).toHaveLength(1);
			expect(world.db.sqlite.prepare("SELECT count(*) AS n FROM events WHERE event_type='steer.applied'").get()).toEqual({ n: path === "provider" ? 2 : 1 });
		});
	});

	it.each(["foreground", "background"] as const)("withholds a %s child result and notice until the pending Guide is answered", async mode => {
		let spawned = false;
		await withAsyncKeepWorld({ tag: `teammate-guide-${mode}`, teammates: [steerTeammate()], script: call => {
			if (call.actorId === "actor_captain") {
				if (spawned) return { text: "CAPTAIN ACK" };
				spawned = true;
				return { tools: [{ tool_call_id: "spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD ORIGINAL", mode, target: { kind: "teammate", teammate_id: STEER_TEAMMATE } } }] };
			}
			return { text: call.turnRequest === 1 ? "OLD CHILD RESULT" : "GUIDED CHILD RESULT" };
		} }, async world => {
			const held = world.model.holdRequest(call => call.actorId !== "actor_captain"); const running = world.sendCaptain("DELEGATE ORIGINAL");
			try {
				const first = await held.entered;
				guideTeammate(world, first, "CHANGE CHILD RESULT"); held.release(); await running; await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(world.model.requests.filter(call => call.actorId !== "actor_captain")).toHaveLength(2);
				const received = world.model.requests.filter(call => call.actorId === "actor_captain" && call.index > first.index).map(call => JSON.stringify(call.request.input)).join("\n");
				expect(received).toContain("GUIDED CHILD RESULT"); expect(received).not.toContain("OLD CHILD RESULT");
				expect(readTurnSteersSync(world.db, first.turnId!)[0]!.status).toBe("applied");
			} finally { held.release(); await running; }
		});
	});

	it.each(["foreground", "background"] as const)("does not revive a %s child with pending Guide after its parent is stopped", async mode => {
		await withAsyncKeepWorld({ tag: `teammate-guide-parent-stop-${mode}`, teammates: [steerTeammate()], script: call => call.actorId === "actor_captain" && call.turnRequest === 1
			? { tools: [{ tool_call_id: "spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD ORIGINAL", mode, target: { kind: "teammate", teammate_id: STEER_TEAMMATE } } }] }
			: { text: "LATE OLD RESULT" } }, async world => {
			const held = world.model.holdRequest(call => call.actorId !== "actor_captain");
			const running = world.sendCaptain("DELEGATE THEN STOP");
			try {
				const child = await held.entered;
				guideTeammate(world, child, "GUIDE MUST NOT REVIVE CHILD");
				await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, { client_command_id: "stop-parent", payload: { requested_by: { actor_id: "actor_captain" } } });
				held.release(); await running; await world.waitForAgentsIdle(); await world.waitForCaptainIdle();
				expect(world.model.requests.filter(call => call.actorId !== "actor_captain")).toHaveLength(1);
				expect(readTurnSteersSync(world.db, child.turnId!)[0]!.status).toBe("needs_retarget");
				expect((await world.turns(child.request.provenance.conversation_id!))[0]!.status).toBe("cancelled");
				expect(await world.text()).not.toContain("LATE OLD RESULT");
			} finally { held.release(); await running; }
		});
	});
});
