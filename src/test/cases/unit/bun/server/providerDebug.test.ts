import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute } from "../../../../../server";
import { disposeCaptainReminderWatch } from "../../../../../server/runtime/reminderWatch";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../../config";
import { HttpModelProviderAdapter } from "../../../../../model";
import { ensureTeammateConversation, readArtifactBytesSync } from "../../../../../storage";
import { createDeterministicIdSource } from "../../../../support";
import { createInMemoryTeammateRegistry } from "../../../../support/harnesses/appServerHarness";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("provider debug payloads across direct Conversation runtimes", () => {
	for (const owner of ["Captain", "Teammate", "Nimbling"] as const) {
		for (const enabled of [true, false]) {
			it(`${owner} debug=${enabled} keeps the actual request body only when enabled, without authentication headers`, async () => {
				const db = await openTempSessionDb();
				await ensureCaptainSessionFacts(db, undefined, () => new Date().toISOString());
				const wire: string[] = [];
				const secret = "sk-task31-fake-fetch-only";
				const adapter = new HttpModelProviderAdapter({
					provider_id: "openai", api_key_env: "TASK31_FAKE_KEY", liveProviderCalls: true,
					readEnv: () => secret,
					// This is the only transport: no listener, real provider or network request.
					fetch: async (ignoredUrl, init) => {
						expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
						wire.push(String(init?.body));
						return new Response([
							'data: {"type":"response.output_text.delta","delta":"Done."}', "",
							'data: {"type":"response.completed","response":{"id":"resp_task31","status":"completed"}}', "",
							"data: [DONE]", "",
						].join("\n"), { status: 200 });
					},
				});
				const registry = createInMemoryTeammateRegistry([teammateDefinition("reviewer", "Review")]);
				const config = resolveDefaultProductModelRuntimeConfig();
				const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
					db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
					ids: createDeterministicIdSource(`provider-debug-${owner}-${enabled}`),
					model: { provider_id: "openai", model_id: "gpt-6.1-sol" },
					graphGeneratorModel: { provider_id: "openai", model_id: "gpt-6.1-sol" },
					modelAdapters: [adapter], teammateRegistry: registry.registry,
					modelRuntimeConfig: { ...config, debug: { persistRawModelPayloads: enabled } },
					shellRuntime: "disabled", liveProviderCalls: false,
				});
				try {
					const text = `ACTUAL ${owner} USER BODY debug=${enabled}`;
					let conversationId = "conversation_captain";
					if (owner === "Captain") {
						const result = await postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
							client_command_id: "debug-captain", payload: { message_text: text, conversation_id: "conversation_captain",
								requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
						});
						expect(result.body.status).toBe("completed");
					} else {
						if (owner === "Teammate") conversationId = ensureTeammateConversation(db, { teammate_id: "reviewer", name: "Reviewer" }).conversation_id;
						else {
							const created = await handleAppServerHttpMutationRequest(context, { method: "POST", path: `/sessions/${context.sessionId}/nimblings`,
								body: JSON.stringify({ client_command_id: "debug-nimbling", payload: {} }) });
							const body = JSON.parse(created.body);
							expect(body.status).toBe("created");
							conversationId = body.conversation_id;
						}
						const sent = await handleAppServerHttpMutationRequest(context, { method: "POST", path: `/sessions/${context.sessionId}/conversations/${conversationId}/agent-messages`,
							body: JSON.stringify({ client_command_id: "debug-direct", payload: { message: text } }) });
						expect(sent.statusCode).toBe(200);
					}
					await context.agentRuntime!.waitForIdle();
					await context.captainInteractionService!.waitForIdle!();
					expect(wire).toHaveLength(1);
					expect(wire[0]).toContain(text);
					expect(db.sqlite.prepare("SELECT status FROM turns WHERE conversation_id=?").all(conversationId)).toEqual([{ status: "completed" }]);
					const links = db.sqlite.prepare(`SELECT link.artifact_id FROM artifact_links link
						JOIN model_calls call ON call.model_call_id=link.operation_id JOIN turns turn_row ON turn_row.turn_id=call.turn_id
						WHERE turn_row.conversation_id=? AND link.role='model.provider.request'`).all(conversationId) as Array<{ artifact_id: string }>;
					expect(links).toHaveLength(enabled ? 1 : 0);
					if (!enabled) expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM artifact_links WHERE role LIKE 'model.provider.%'").get()).toEqual({ n: 0 });
					if (enabled) {
						const bytes = readArtifactBytesSync(db, links[0]!.artifact_id)!;
						const raw = new TextDecoder().decode(bytes);
						const payload = JSON.parse(raw);
						expect(payload.body).toEqual(JSON.parse(wire[0]!));
						expect(payload).toMatchObject({ kind: "request", redaction: { applied: true } });
						expect(raw).toContain(text);
						expect(raw).not.toContain(secret);
						for (const header of ["headers", "Authorization", "authorization", "x-api-key", "api_key"]) expect(payload).not.toHaveProperty(header);
					}
				} finally {
					await context.agentRuntime?.stop();
					await context.captainInteractionService?.waitForIdle?.();
					context.captainInteractionService?.dispose?.();
					disposeCaptainReminderWatch(context);
				}
			});
		}
	}
});
