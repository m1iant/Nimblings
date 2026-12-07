import { describe, expect, it, vi } from "vitest";

import { createAppServerContextWithoutCaptain } from "../../../../../server/bootstrap/createAppServerContext";
import { assertCaptainToolActor, configuredTeammateCapability } from "../../../../../server/operations/teammateCapability";
import { createTeammateRegistry } from "../../../../../config/teammateRegistry";
import type { ToolExecutionContext } from "../../../../../tools";
import type { JsonValue } from "../../../../../core";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	addTeammate,
	addTurn,
	openIdleWorld,
	CAPTAIN_HANDLE,
} from "../../../../support/fixtures/storage/teammateIdleFixture";
import { startTurn } from "../../../../../storage";

// Teammate tools (list, create, update, delete, refresh) are called by Captain only. The caller is found from the real Actor of the
// call's Turn: there is no stand-in for "actor_captain" when no such Actor exists. Clock: 2030-01-01.

const START = "2030-01-01T00:00:00.000Z";
const MESSAGE = "Only Captain can list, create or change Teammates. If a Teammate needs to change, say so in your reply so Captain or the user can do it.";
const FORBIDDEN = "teammate_tool_forbidden";

describe("Teammate tools: Captain only, found from real Actor rows", () => {
	it("allows Captain's Turn and refuses a Teammate's Turn, with the Teammate's actor kind in the answer", async () => {
		const world = await openIdleWorld(START);
		const registry = createTeammateRegistry();
		const context = createAppServerContextWithoutCaptain({
			db: world.db, sessionId: world.db.session.session_id, ids: createDeterministicIdSource("teammate-tools-captain-only"), now: () => world.tick(),
			model: { provider_id: "fake", model_id: "unused" }, adapter: new FakeProviderAdapter({ scripts: [] }), shellRuntime: "disabled", teammateRegistry: registry,
		});
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing tool invocation service");
		const call = (turnId: string, toolId: string, input: JsonValue) => {
			const owner = world.db.sqlite.prepare("SELECT actor_id, conversation_id FROM turns WHERE turn_id=?").get(turnId) as { actor_id: string; conversation_id: string };
			if ((world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId) as { status: string }).status === "queued") startTurn(world.db, turnId, world.tick());
			return service.execute({ tool_id: toolId, input, surface: "test", provenance: { ...owner, turn_id: turnId } });
		};
		const captainTurn = addTurn(world, CAPTAIN_HANDLE, "captain_only");
		const chatTurn = addTurn(world, addTeammate(world, "planner"), "captain_only_chat");
		expect((await call(captainTurn, "tool:teammate.list", {})).result.ok).toBe(true);
		const refused = await call(chatTurn, "tool:teammate.list", {});
		expect(refused.result).toMatchObject({ ok: false, error: { code: FORBIDDEN, message: MESSAGE }, structured: { actor_kind: "teammate" } });
		const create = await call(chatTurn, "tool:teammate.create", { id: "never", name: "Never", description: "x", prompt: "x", ui: { icon_meaning: "test" } });
		expect(create.result).toMatchObject({ ok: false, error: { code: FORBIDDEN, message: MESSAGE } });
		expect(await registry.get(world.db.session.project_root, "never")).toBeNull();
	});

 it("announces successful tool create and update through the workspace Teammate change callback", async () => {
  const world = await openIdleWorld(START);
  const onTeammatesChanged = vi.fn();
  const capability = configuredTeammateCapability({
   db:world.db,sessionId:world.db.session.session_id,ids:createDeterministicIdSource("teammate-notify"),now:()=>world.tick(),
   model:{provider_id:"fake",model_id:"unused"},adapter:new FakeProviderAdapter({scripts:[]}),shellRuntime:"disabled",teammateRegistry:createTeammateRegistry(),onTeammatesChanged,
  });
  const turn = addTurn(world,CAPTAIN_HANDLE,"teammate_notify_captain");
  let sequence = 0;
  const call = async (toolId:string,input:JsonValue) => {
   const handler = capability.handlers!.find(handler => handler.spec.tool_id === toolId)!;
   const execution = {tool_invocation_id:`notify_${++sequence}`,provenance:{actor_id:"actor_captain",conversation_id:CAPTAIN_HANDLE.conversationId,turn_id:turn}} as ToolExecutionContext;
   return {result:await handler.execute(await handler.validate!(input,execution),execution)};
  };
  const created = await call("tool:teammate.create",{id:"notify-person",name:"Notify",description:"Audit",prompt:"Audit carefully",ui:{icon_meaning:"review"}});
  expect(created.result, JSON.stringify(created.result)).toMatchObject({ok:true});
  expect(onTeammatesChanged).toHaveBeenCalledTimes(1);
  expect((await call("tool:teammate.update",{id:"notify-person",patch:{name:"Notify updated"}})).result).toMatchObject({ok:true});
  expect(onTeammatesChanged).toHaveBeenCalledTimes(2);
  expect((await call("tool:teammate.update",{id:"missing",patch:{name:"Missing"}})).result.ok).toBe(false);
  expect(onTeammatesChanged).toHaveBeenCalledTimes(2);
 });

	it("has no actor_captain stand-in: the id alone, with no Actor row, is refused; the Captain Actor row is accepted", async () => {
		const db = await openTempSessionDb();
		const withoutCaptain = { provenance: { actor_id: "actor_captain" } } as never;
		expect(await assertCaptainToolActor(db, withoutCaptain)).toMatchObject({ allowed: false, code: FORBIDDEN, message: MESSAGE });
		expect(await assertCaptainToolActor(db, { provenance: {} } as never)).toMatchObject({ allowed: false, code: FORBIDDEN, message: MESSAGE });
		const world = await openIdleWorld(START);
		expect(await assertCaptainToolActor(world.db, { provenance: { actor_id: "actor_captain" } } as never)).toEqual({ allowed: true });
	});
});
