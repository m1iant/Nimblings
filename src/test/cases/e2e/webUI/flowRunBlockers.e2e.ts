import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { ViteDevServer } from "vite";
import { startNimblingsWorkspaceServer, type StartedNimblingsWorkspaceServer } from "../../../../server";
import { CAPTAIN_GRAPH_CREATE_TOOL_ID } from "../../../../turnLoop";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../../model";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import { testTime } from "../../../support/common/testTime";
import { FakeProviderAdapter, type FakeProviderEvent } from "../../../support/fakes/modelProviderFake";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

let workspace:string, host:StartedNimblingsWorkspaceServer|undefined, vite:ViteDevServer|undefined, baseUrl:string, teammateId:string;
let releaseAgent:(()=>void)|undefined;
const output=resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR ?? `artifacts/test-runs/blockers-${process.pid}`);
const screenshots=join(output,"screenshots");
test.beforeEach(async ({page,request})=>{
	workspace=await mkdtemp(join(tmpdir(),"nimblings-run-blockers-"));
	const turns=new Set<string>(), graphsCreated=new Set<string>(); let shellStarted=false, agentStarted=false, agentOwner:string|undefined;
	releaseAgent=undefined;
	class Adapter extends FakeProviderAdapter {
		override async *stream(input:AdapterStreamInput):AsyncIterable<ModelStreamEvent> {
			const text=JSON.stringify(input.request), turn=String(input.request.provenance.turn_id), conversation=input.request.provenance.conversation_id; const events:FakeProviderEvent[]=[];
			if(text.includes("HOLD-BLOCKER-AGENT")&&conversation!==agentOwner){
				await new Promise<void>(resolve=>{releaseAgent=resolve;input.cancellation?.onAbort(()=>resolve());});
				events.push({kind:"text_delta",text:"Background blocker task completed."});
			}else if(text.includes("START-BACKGROUND-AGENT")&&!agentStarted){
				agentStarted=true;agentOwner=conversation;
				events.push({kind:"tool_call_completed",tool_call:{tool_call_id:"owned-agent",tool_id:"tool:agent.spawn",arguments_json:{prompt:"HOLD-BLOCKER-AGENT",mode:"background",target:{kind:"new"}}}});
			}else if((text.includes("START-BACKGROUND-SHELL")||text.includes("START-FOREGROUND-SHELL"))&&!shellStarted){
				shellStarted=true;
				events.push({kind:"tool_call_completed",tool_call:{tool_call_id:"owned-shell",tool_id:"tool:shell.exec",arguments_json:{command:"printf started > shell-started; while [ ! -f shell-release ]; do sleep 0.05; done",mode:text.includes("START-FOREGROUND-SHELL")?"foreground":"background"}}});
			}else if(!turns.has(turn)&&((text.includes("CREATE-BOUND")&&!graphsCreated.has("bound"))||(text.includes("CREATE-UNBOUND")&&!graphsCreated.has("unbound")))){
				turns.add(turn); const bound=text.includes("CREATE-BOUND");
				graphsCreated.add(bound?"bound":"unbound");
				const builder=createGraphFixtureBuilder({contract:{teammate_refs:bound?[{teammateId: teammateId}]:[]}}).start("start_1");
				if(bound) builder.typeScriptNode("work_1",{code:'return "done";'});
				else builder.shellNode("work_1",{shell:"/bin/sh",command:"printf started > graph-started; while [ ! -f graph-release ]; do sleep 0.05; done",timeout_ms:testTime(30_000)});
				const graph=builder.end("end_1").edge("in_1","start_1","work_1").edge("out_1","work_1","end_1").build();
				events.push({kind:"tool_call_completed",tool_call:{tool_call_id:`graph-${turn}`,tool_id:CAPTAIN_GRAPH_CREATE_TOOL_ID,arguments_json:graphSourceArgs({name:bound?"Bound blocker graph":"Unbound blocker gate",execution_profile:{rerun:"safe",recovery:"resume",reason:"Isolated blocker acceptance"},draft_graph:graph})}});
			}else events.push({kind:"text_delta",text:"Ready."});
			yield* new FakeProviderAdapter({scripts:[{script_id:"response",events}]}).stream(input);
		}
	}
	const adapter=new Adapter({id:"fake-blockers"});
	host=await startNimblingsWorkspaceServer({workspaceRoot:workspace,globalConfigPath:join(workspace,"global.json"),skillUserHome:join(workspace,"home"),host:"127.0.0.1",port:0,liveProviderCalls:false,modelAdapters:[adapter],model:{provider_id:adapter.id,model_id:"deterministic"},graphGeneratorModel:{provider_id:adapter.id,model_id:"deterministic"}});
	const proxy=await startViteProxy(host.url,"workspace");vite=proxy.server;baseUrl=proxy.baseUrl;
	const created=await request.post(`${host.url}/workspace/teammates`,{data:{client_command_id:"create-worker",teammate:{name:"Blocker worker",description:"Runs the owned acceptance command",prompt:"Work on the user's request."}}});
	const body=await created.json();expect(body.status).toBe("completed");teammateId=body.teammate_id;
	await page.addInitScript(()=>window.addEventListener("error",event=>{if(typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")){event.preventDefault();event.stopImmediatePropagation();}},true));
	await mkdir(output,{recursive:true});await mkdir(screenshots,{recursive:true});
	await writeFile(join(output,`owned-${test.info().testId}.json`),JSON.stringify({pid:process.pid,workspace,host:host.url,web:baseUrl,live_provider_calls:false}));
});
test.afterEach(async()=>{
	releaseAgent?.();
	await Promise.all([writeFile(join(workspace,"shell-release"),"release"),writeFile(join(workspace,"graph-release"),"release")]);
	closeAllConnections(host?.listener.server);closeAllConnections(vite?.httpServer);
	try{await Promise.all([host?.close(),vite?.close()]);}
	finally{await rm(workspace,{recursive:true,force:true});await writeFile(join(output,`closed-${test.info().testId}.json`),JSON.stringify({workspace_removed:!existsSync(workspace),product_closed:!host?.listener.server.listening,web_closed:!vite?.httpServer?.listening}));host=undefined;vite=undefined;}
});
async function root(page:Page,text:string){
	const captainItem=page.locator('.tree-title[data-tree-kind="captain"]');if(await captainItem.count()) await captainItem.click();
	await page.getByPlaceholder("Ask Captain anything, or describe a Graph you want").fill(text);
	await page.getByRole("button",{name:"Send",exact:true}).click();
}
async function openGraph(page:Page,bound=true){await page.locator('.tree-title[data-tree-kind="graph"]',{hasText:bound?"Bound blocker graph":"Unbound blocker gate"}).click();}
async function background(page:Page,foreground=false){
	const session=new URL(page.url()).searchParams.get("session")!;
	const owner=await (await page.request.post(`${host!.url}/sessions/${session}/teammates/${teammateId}/conversation`,{data:{client_command_id:"open-teammate",payload:{}}})).json();
	expect(owner.conversation_id).toBeTruthy();
	const sent=await page.request.post(`${host!.url}/sessions/${session}/conversations/${owner.conversation_id}/agent-messages`,{data:{client_command_id:"start-background",payload:{message:foreground?"START-FOREGROUND-SHELL":"START-BACKGROUND-SHELL"}}});
	expect(sent.ok(),await sent.text()).toBe(true);
	await expect.poll(()=>existsSync(join(workspace,"shell-started")),{timeout:testTime(20_000)}).toBe(true);
	if(!foreground) await expect.poll(async()=>{const data=await(await page.request.get(`${host!.url}/sessions/${session}/teammates/${teammateId}`)).json();return data.teammate?.participation?.active_turn_count;}).toBe(0);
}
for(const theme of ["classic","notebook"]){
	test(`background Agent blocker reveals and selects its folded sidebar row (${theme})`,async({page})=>{
		await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);
		await root(page,"CREATE-BOUND");await openGraph(page);
		const session=new URL(page.url()).searchParams.get("session")!;
		const owner=await(await page.request.post(`${host!.url}/sessions/${session}/teammates/${teammateId}/conversation`,{data:{client_command_id:"open-agent-owner",payload:{}}})).json();
		await page.request.post(`${host!.url}/sessions/${session}/conversations/${owner.conversation_id}/agent-messages`,{data:{client_command_id:"start-agent",payload:{message:"START-BACKGROUND-AGENT"}}});
		const sidebar=page.getByRole("navigation",{name:"Session Tree"});
		const work=sidebar.locator('.background-work-row[data-background-kind="spawn"]');
		await expect(work).toHaveCount(1);const spawnId=await work.getAttribute("data-background-id");
		await sidebar.locator('[data-tree-item-id="processes"]').click();await expect(work).toHaveCount(0);
		await page.locator(".graph-runtime-strip").getByRole("button",{name:"Run",exact:true}).click();
		const blockers=page.getByTestId("flow-run-blockers");await expect(blockers).toContainText("A background agent task has not finished");
		await blockers.getByRole("button",{name:"Show in sidebar",exact:true}).click();
		const selected=sidebar.locator(`[data-background-id="${spawnId}"]`);
		await expect(selected).toBeVisible();await expect(selected).toBeInViewport();await expect(selected).toHaveClass(/background-selected/);
		await expect(sidebar.locator(`[data-background-link="${spawnId}"][data-relation="launched"]`)).toHaveCount(1);
		await expect(page.locator(".graph-page")).toBeVisible();
	});
	test(`real background command blocks Run and its link opens the process to Stop (${theme})`,async({page})=>{
		await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);
		await root(page,"CREATE-BOUND");await openGraph(page);await background(page);
		await page.locator(".graph-runtime-strip").getByRole("button",{name:"Run",exact:true}).click();
		const blockers=page.getByTestId("flow-run-blockers");await expect(blockers).toContainText("A background command is still running");
		await page.screenshot({path:join(screenshots,`blockers-run-${theme}.png`)});
		await expect(page.getByTestId("graph-run-failure")).toHaveCount(0);
		await blockers.getByRole("button",{name:"Open detail",exact:true}).click();
		await expect(page.getByTestId("process-stop")).toBeVisible();
		for (const width of [1440, 1200]) {
			await page.setViewportSize({width,height:900});
			await page.screenshot({path:join(screenshots,`${theme}-${width}-process-running.png`)});
		}
		await page.getByTestId("process-stop").click();
		await expect(page.getByTestId("process-stop")).toHaveCount(0);
		await openGraph(page);
		// Exit notification is real work: retry only once its automatic Turn has finished.
		await expect.poll(async()=>{const session=new URL(page.url()).searchParams.get("session")!;const data=await(await page.request.get(`${host!.url}/sessions/${session}/teammates/${teammateId}`)).json();return data.teammate?.participation?.active_turn_count===0 && data.teammate?.participation?.turn_count>=2;},{timeout:testTime(20_000)}).toBe(true);
		await page.locator(".graph-runtime-strip").getByRole("button",{name:"Run",exact:true}).click();await expect(page.locator('.tree-title[data-tree-kind="flow"]')).toHaveCount(1);
		await expect(page.getByTestId("graph-run-failure")).toHaveCount(0);
		await expect(blockers).toHaveCount(0);
	});
	test(`queued failure appears live, survives reload, and stays dismissed (${theme})`,async({page})=>{
		await page.addInitScript(theme=>localStorage.setItem("nimblings:theme",theme),theme);await page.goto(`${baseUrl}/ui`);
		await root(page,"CREATE-UNBOUND");await openGraph(page,false);await page.locator(".graph-runtime-strip").getByRole("button",{name:"Run",exact:true}).click();
		await expect.poll(()=>existsSync(join(workspace,"graph-started"))).toBe(true);
		await root(page,"CREATE-BOUND");await openGraph(page);
		const session=new URL(page.url()).searchParams.get("session")!;
		let current=await(await page.request.get(`${host!.url}/sessions/${session}`)).json();
		const preview=current.preview_graphs?.find((graph:{name:string})=>graph.name==="Bound blocker graph");
		if(preview){
			const detail=await(await page.request.get(`${host!.url}/sessions/${session}/graph-previews/${preview.graph_preview_id}`)).json();
			const confirmed=await(await page.request.post(`${host!.url}/sessions/${session}/graph-previews/confirm`,{data:{client_command_id:"confirm-bound",payload:{graph_id:preview.graph_id,preview_id:preview.graph_preview_id,preview_hash:detail.preview_hash,confirmed:true,source:"webui_graph_preview_confirm",requested_by:{actor_id:"actor_captain"}}}})).json();
			expect(confirmed.status).toBe("completed");
			current=await(await page.request.get(`${host!.url}/sessions/${session}`)).json();
		}
		const graph=current.graphs.find((graph:{name:string})=>graph.name==="Bound blocker graph");expect(graph).toBeTruthy();
		// The UI deliberately disables Run while another Flow is active. Queue setup uses the actual Command route.
		const queued=await(await page.request.post(`${host!.url}/sessions/${session}/graph-versions/${graph.selected_graph_version_id}/runs`,{data:{client_command_id:"queued-bound",payload:{graph_id:graph.graph_id,requested_by:{actor_id:"actor_captain"}}}})).json();
		expect(queued).toMatchObject({status:"accepted",command_type:"graph.run",target_ref:{kind:"graph_version"}});
		await background(page,true);await writeFile(join(workspace,"graph-release"),"release");
		const notice=page.getByTestId("graph-run-failure");await expect(notice).toContainText("The last FlowRun could not start");await expect(notice).toContainText("A reply is waiting for its tool to finish");
		await page.screenshot({path:join(screenshots,`blockers-queued-${theme}.png`)});
		await page.reload();await openGraph(page);await expect(notice).toBeVisible();await notice.getByRole("button",{name:"Dismiss",exact:true}).click();
		await page.reload();await openGraph(page);await expect(notice).toHaveCount(0);
	});
}

// Replay checks the real Graph/preview request; its expected outcome must not change the command.
import { ReplayWatchController } from "../../../tooling/replay/commands/replayWatch";
import { assertReplayPageActionRequest } from "../../../tooling/replay/commands/replayPageActionGate";
import { buildPreviewConfirmRequest } from "../../../tooling/replay/engine/batch2ActionRequest";
import { resolvePreviewRequester } from "../../../tooling/replay/engine/batch2ActionResolution";
import { executeScenarioActions, type AppServerRequest } from "../../../tooling/replay/engine/runtime";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { parseWebUIActions, type WebUIWaitFor } from "../../../tooling/replay/webuiActionSchema";

for (const entry of ["Graph", "preview-pair"] as const) {
 for (const outcome of ["correct-code", "wrong-code", "unexpected-success"] as const) {
  test(`Replay Run ${entry}: ${outcome} preserves the actual page command`, async ({ page }) => {
   await page.goto(`${baseUrl}/ui`);
   await root(page, "CREATE-BOUND"); await openGraph(page);
   const sessionId = new URL(page.url()).searchParams.get("session")!;
   const session = await (await page.request.get(`${host!.url}/sessions/${sessionId}`)).json();
   const previewSummary = session.preview_graphs.find((graph: { name: string }) => graph.name === "Bound blocker graph");
   expect(previewSummary).toBeTruthy();
   const preview = await (await page.request.get(`${host!.url}/sessions/${sessionId}/graph-previews/${previewSummary.graph_preview_id}`)).json();
   if (entry === "Graph") {
    // A standalone Run starts from a published Graph. Confirmation inside the
    // replay would declare a paired Run and require its real browser hold.
    const confirm = buildPreviewConfirmRequest({ session_id: sessionId, client_command_id: "fixture-publish", graph_id: preview.graph_id,
     preview_id: preview.graph_preview_id, preview_hash: preview.preview_hash, requested_by: resolvePreviewRequester(preview) });
    const published = await page.request.post(`${host!.url}${confirm.path}`, { data: confirm.body });
    expect(await published.json()).toMatchObject({ status: "completed", result_ref: { kind: "graph_version" } });
    await page.reload();
   }
   if (outcome !== "unexpected-success") await background(page);
   const reference = { type: "preview", scope: "latest", graph_binding_id: "graph-primary" };
   const action = (kind: string, target: object) => ({ action_id: kind.replaceAll(".", "-"), kind, target, payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(5000) });
   const original = parseScenarioInputDocuments(JSON.stringify({
    scenario_id: "example-3-parallel-audit", title: "Replay Run wiring", description: "Command composition, not a recorded story.", classification: "large_visual_scenario", input_state: "strict_ready", workspace: { seed_files: [] },
    actors: [{ actor_key: "captain", expected_kind: "captain" }], channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }],
    graph_bindings: [{ binding_id: "graph-primary", source: { kind: "captain_graph_create_tool_result", captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "create-graph" } }],
    actions: [action("session.create", { control: "new_session" }), { ...action("captain.prompt.submit", { ref: { type: "session", scope: "current" } }), message_entry_id: "captain-message" }, action("graph.preview.confirm", { ref: reference }), action("graph.run.start", { ref: reference })],
    lifecycle_controls: [], resource_policy: { require_replay_resource_scope: true, external_network: "deny", requested_loopback_ports: 0, cleanup_required: true, protected_worktree_unchanged: true }, acceptance: { required_causal_links: ["response_to_model_call"] },
   }), [
    { entry_id: "captain-message", channel_id: "captain", turn_ordinal: 1, kind: "message", role: "user", content: "CREATE-BOUND" },
    { entry_id: "captain-response", channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, kind: "model_response", role: "assistant", content: null, tool_calls: [{ tool_call_id: "create-graph", tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID, arguments_json: graphSourceArgs({ name: "Run wiring input", execution_profile: { rerun: "safe", recovery: "restart", reason: "Isolated command composition." }, draft_graph: createGraphFixtureBuilder().start("start_1").end("end_1").edge("done_1", "start_1", "end_1").build() }) }] },
   ].map(entry => JSON.stringify(entry)).join("\n"));
   const runAction = original.actions.find(action => action.kind === "graph.run.start")!;
   const expected: WebUIWaitFor = { kind: "command.result", status: "failed", code: outcome === "wrong-code" ? "wrong_rejection_reason" : "flow_teammates_busy" };
   const scenario = { ...original, actions: parseWebUIActions(original.actions.map(action => JSON.stringify(action === runAction ? { ...action, wait_for: expected, timeout_ms: testTime(5000) } : action)).join("\n")) };
   const controller = new ReplayWatchController("fast", process.cwd(), { viewport: { width: 1200, height: 900 }, headless: true, cacheDir: join(workspace, "replay-vite") });
   // Reuse this fixture's real connected product page; bootstrap/Live chrome is outside this command-wiring test.
   Object.assign(controller, { page, sessionId });
   const browserRequests: AppServerRequest[] = [], dispatchedRuns: AppServerRequest[] = [];
   let received: Record<string, unknown> | undefined, version: string | undefined;
   const captainResult = { status: "completed", result_ref: { kind: "graph_preview", graph_id: preview.graph_id, graph_preview_id: preview.graph_preview_id } };
   const request = async (command: AppServerRequest): Promise<unknown> => {
    if (command.path === "/sessions") return { status: "completed", result_ref: { kind: "session", session_id: sessionId } };
    if (command.path.endsWith("/captain-turns")) return captainResult; // Already created through the real Captain above.
    const response = await fetch(`${host!.url}${command.path}`, { method: command.method, headers: { "Content-Type": "application/json" }, ...(command.body ? { body: JSON.stringify(command.body) } : {}) });
    return response.json();
   };
   try {
    const browserPage = await controller.requireProductPage(Number(new URL(host!.url).port), sessionId);
    browserPage.on("request", command => { const url = new URL(command.url()); if (command.method() === "POST" && /\/runs$/.test(url.pathname)) browserRequests.push({ method: "POST", path: url.pathname + url.search, body: command.postDataJSON() }); });
    const execution = executeScenarioActions({
     scenario_input: scenario, resolve_graph_binding: () => preview.graph_id, request,
     before_action_boundary: async (action, state) => {
      if (action.kind === "graph.run.start" || entry === "preview-pair" && action.kind === "graph.preview.confirm") await controller.beforeAction(action, state, Number(new URL(host!.url).port));
      if (action.kind === "graph.run.start") version = state.graphs[0]!.graph_version_id!;
     },
     execute_action_command: async input => {
      if (input.action.kind !== "graph.run.start" && !(entry === "preview-pair" && input.action.kind === "graph.preview.confirm")) return input.execute(input.request);
      if (input.action.kind === "graph.preview.confirm") {
       const result = await controller.executeActionCommand(input);
       // The page already requested Run, but confirmation holds it for the
       // next normalized action; no Run identity has been admitted yet.
       expect(browserRequests).toHaveLength(1);
       expect(dispatchedRuns).toHaveLength(0);
       return result;
      }
      expect(input.request.page_action_plan).toEqual(entry === "preview-pair" ? { kind: "paired-run", source_action_id: "graph-preview-confirm" } : undefined);
      expect(browserRequests).toHaveLength(entry === "preview-pair" ? 1 : 0);
      let baseline: AppServerRequest | undefined;
      await executeScenarioActions({ scenario_input: original, resolve_graph_binding: () => preview.graph_id, request: async command => {
       if (command.path.endsWith("/graph-previews/confirm")) return { status: "completed", result_ref: { kind: "graph_version", graph_version_id: version } };
       if (command.method === "POST" && /\/runs$/.test(command.path)) { baseline = command; return { status: "accepted", target_ref: { flow_run_id: "planning-only" } }; }
       return request(command);
      } });
      const result = await controller.executeActionCommand({ ...input, observe_dispatch: actual => {
       assertReplayPageActionRequest(input.request, actual);
       dispatchedRuns.push(actual);
       input.observe_dispatch!(actual);
      } });
      expect(browserRequests).toHaveLength(1);
      const actual = browserRequests[0]!;
      expect(actual.path).toBe(`/sessions/${sessionId}/graph-versions/${version}/runs`);
      expect(input.request.body).toEqual(baseline!.body);
      assertReplayPageActionRequest(baseline!, input.request);
      assertReplayPageActionRequest(baseline!, actual);
      expect(dispatchedRuns).toHaveLength(1);
      expect(dispatchedRuns[0]!.body).toEqual(actual.body);
      expect((actual.body as { payload: object }).payload).not.toHaveProperty("conversation_id");
      received = result as Record<string, unknown>; return result;
     },
    });
    if (outcome === "correct-code") await execution;
    else await expect(execution).rejects.toMatchObject({ code: outcome === "unexpected-success" ? "ACTION_WAIT_UNSATISFIED" : "APP_SERVER_ACTION_FAILED" });
    expect(browserRequests).toHaveLength(1);
    expect(received?.status).toBe(outcome === "unexpected-success" ? "accepted" : "failed");
    if (outcome !== "unexpected-success") expect(received?.error).toMatchObject({ code: "flow_teammates_busy" });
   } finally { await controller.close(); }
  });
 }
}
