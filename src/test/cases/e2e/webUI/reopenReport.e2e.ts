import { sessionControl } from "../../../support/fixtures/server/restartHostScenarios.support";
import type { HandBackAction } from "../../../../webUI/sessions/reopenHandback";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import { RESTART_SESSION_ID, withRestartHost, type RestartHostRun } from "../../../support/fixtures/server/restartHost.support";
import { closeAllConnections, startViteProxy } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";
import type { SessionProcessesDTO, SessionReopenReportsDTO } from "../../../../server";
import { testTime } from "../../../support/common/testTime";
import { executeExtendedVisibleCommand } from "../../../tooling/replay/commands/replayWatchExtended";
import { parseWebUIActions } from "../../../tooling/replay/webuiActionSchema";
import type { AppServerRequest } from "../../../tooling/replay/engine/runtime";

const output=resolve(process.env.NIMBLINGS_TEST_OUTPUT_DIR??join(tmpdir(),`wp16-reopen-report-${process.pid}`));
type Theme="classic"|"notebook";
// Optional durable review deliverables. Other test artifacts keep the run-owned output root.
const reviewShots=process.env.NIMBLINGS_REOPEN_REVIEW_SHOTS?.trim();
async function reviewShot(page:Page,name:string) {
 if(!reviewShots)return;
 await mkdir(reviewShots,{recursive:true});await page.screenshot({path:join(reviewShots,`${name}-after.png`)});
}

async function reopenedBoundary(page:Page,theme:Theme,boundary:string,exit:"SIGTERM"|"SIGKILL",check:(run:RestartHostRun,hostUrl:string)=>Promise<void>,advanceMs=0) {
 await mkdir(output,{recursive:true});
 await page.addInitScript(value=>localStorage.setItem("nimblings:theme",value),theme);
 await page.addInitScript(()=>window.addEventListener("error",event=>{if(event.message.startsWith("ResizeObserver loop")){event.preventDefault();event.stopImmediatePropagation();}},true));
 await withRestartHost(boundary,async run=>{
  run.startChild();await run.waitForEvent("host_started");await run.waitForEvent("boundary_ready");
  run.signalChild(exit);await run.waitForChildExit();
  const now=new Date(Date.now()+advanceMs).toISOString();
  const host=await run.startNextHost(()=>({text:"Only explicit user work reaches this fake provider."}),{now:()=>now});
  const proxy=await startViteProxy(host.url,"workspace");
  try {await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);await expect(page.locator("html")).toHaveAttribute("data-theme",theme);await check(run,host.url);}
  finally {await page.goto("about:blank");closeAllConnections(proxy.server.httpServer);await proxy.server.close();}
 });
}

for(const theme of ["classic","notebook"] as const) {
 for(const leave of [false,true]) test(`${theme}: Run ${leave?"keeps the selected report":"opens its execution when Graph stays selected"}`,async({page})=>{
  await reopenedBoundary(page,theme,"reopen-captain-graph-close","SIGTERM",async(run,hostUrl)=>{
   const session=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}`)).json();
   expect(session.graphs).toHaveLength(1);const graph=session.graphs[0]!;
   await page.locator('.tree-title[data-tree-kind="graph"]').first().click({timeout:testTime(1_000)});
   // End the recovered original Flow through the existing page control before a new Run.
   await page.locator(".tree-flow-stop-control").getByRole("button",{name:"Stop FlowRun",exact:true}).first().click();
   const graphPage=page.locator(".graph-page");await expect(graphPage.getByRole("button",{name:"Run",exact:true})).toBeEnabled();
   let release!:()=>void,arrived=false;
   const held=new Promise<void>(resolve=>{release=resolve;});
   await page.route("**/graph-versions/*/runs",async route=>{
    arrived=true;const response=await route.fetch();await held;await route.fulfill({response});
   });
   try {
    await graphPage.getByRole("button",{name:"Run",exact:true}).click({timeout:testTime(1_000)});await expect.poll(()=>arrived,{timeout:testTime(1_000)}).toBe(true);
    if(leave) {const attention=page.getByRole("region",{name:"Needs attention",exact:true});
   // Entry wording belongs to the report package; this checks its shell placement.
   await expect(attention.locator(":scope > h3 + *").getByRole("button").or(attention.locator(":scope > h3 + button"))).toHaveCount(1);
   await attention.getByRole("button").first().click();await expect(page.locator(".reopen-report-document")).toBeVisible();}
    release();
    // Observe the real UI mutation reaching success, including all awaited read invalidations.
    await expect.poll(()=>page.evaluate(async graphId=>{
     const path="/src/webUI/data/queryClient.tsx",{queryClient}=await import(path);
     return queryClient.getMutationCache().getAll().filter((mutation:{state:{variables?:{graphId?:string};status:string}})=>mutation.state.variables?.graphId===graphId).map((mutation:{state:{status:string}})=>mutation.state.status);
    },graph.graph_id)).toEqual(["success"]);
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())));
    if(leave) {await expect(page.locator(".reopen-report-document")).toBeVisible({timeout:testTime(500)});await expect(page.getByRole("tab",{selected:true})).toContainText("Reopen report");}
    else {await expect(graphPage).toBeVisible();await expect(graphPage.locator(".graph-run-index")).toHaveText("FlowRun 2");await expect(page.getByRole("tab",{selected:true})).toContainText(graph.name);}
    await page.screenshot({path:join(output,`run-${leave?"report":"graph"}-${theme}.png`)});
   } finally {release();}
   expect(run.model!.requests).toHaveLength(0);
  });
 });
 for(const exit of ["SIGTERM","SIGKILL"] as const) test(`${theme}: report and Resume agree after ${exit}`,async({page})=>{
  await reopenedBoundary(page,theme,`reopen-teammate-shell-${exit==="SIGTERM"?"close":"kill"}`,exit,async(run,hostUrl)=>{
   const reports=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   const report=reports.reports[0]!;expect(report.exit_kind).toBe(exit==="SIGTERM"?"closed":"lost");
   const section=report.sections.find(section=>section.actor.actor_kind==="teammate")!;
   const pending=(await run.conversation(section.conversation_id)).pending_resume!;
   expect(pending).toMatchObject({exit_kind:report.exit_kind,had_work:true});
   await page.locator(".reopen-report-compact").click();
   const document=page.locator(".reopen-report-document"),controls=document.locator(".captain-resume-control");
   const fact=exit==="SIGTERM"?"Previous host closed normally.":"Previous host was lost.";
   await expect(document.locator(".reopen-report-epoch-heading")).toContainText(fact);
   await expect(controls).toContainText(fact);await expect(controls).toContainText("Resuming it may be risky.");
   await expect(controls).not.toContainText("did not shut down cleanly");
   await page.screenshot({path:join(output,`exit-${exit}-${theme}.png`)});
   expect(run.model!.requests).toHaveLength(0);
  });
 });
 test(`${theme}: Captain reminder report shows and opens the original call`,async({page})=>{
  await reopenedBoundary(page,theme,"reopen-captain-reminder-close","SIGTERM",async(run,hostUrl)=>{
   const reports=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   const items=reports.reports.flatMap(report=>report.sections.flatMap(section=>section.items)).filter(item=>item.object_ids.reminder_id);
   expect(items.map(item=>item.kind)).toEqual(expect.arrayContaining(["due_reminder","owed_notice"]));
   await page.getByRole("button",{name:"Reopen reports",exact:true}).click();
   for(const item of items) {
    const id=item.initiator.source_ref.tool_invocation_id;expect(id).toBeTruthy();
    const row=page.locator(`.reopen-report-item[data-kind="${item.kind}"][data-object-id="${item.object_id}"]`);
    await expect(row).toContainText("REOPEN-FUTURE-REMINDER");await expect(row).toContainText("43000");await expect(row).toContainText("captain.reminder_set");
    await expect(row).not.toContainText("Source text unavailable");
    await row.getByRole("button",{name:"Open original call",exact:true}).click();
    const detail=page.locator(".operation-detail-page");await expect(detail).toContainText("REOPEN-FUTURE-REMINDER");
    // The real public detail for this exact source is authoritative, independently of tab labels.
    const source=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/operations/${encodeURIComponent(id!)}`)).json();
    expect(source.view.tool_invocation_id).toBe(id);expect(source.view.input_value.note).toBe("REOPEN-FUTURE-REMINDER");
    await page.getByRole("button",{name:"Reopen reports",exact:true}).click();
   }
   await page.screenshot({path:join(output,`reminder-source-${theme}.png`)});
   expect(run.model!.requests).toHaveLength(0);
  },43_001_000);
 });
}
async function openReportedProcess(page:Page) {
 await page.locator('.tree-title[data-tree-kind="captain"]').click();
 await page.getByRole("button",{name:"Background",exact:true}).click();
}
async function scene(page:Page,theme:Theme,informational:boolean,check:(run:RestartHostRun,hostUrl:string)=>Promise<void>) {
 await mkdir(output,{recursive:true});
 await page.addInitScript(value=>localStorage.setItem("nimblings:theme",value),theme);
 await page.addInitScript(()=>window.addEventListener("error",event=>{if(event.message.startsWith("ResizeObserver loop")){event.preventDefault();event.stopImmediatePropagation();}},true));
 const resources:Record<string,unknown>={theme,pid:process.pid,live_provider_calls:false};
 try {await withRestartHost(informational?"reopen-captain-source-spawn-kill":"reopen-report-mixed",async run=>{
  resources.workspace=run.workspaceRoot;
  run.startChild();const child=await run.waitForEvent("host_started");resources.child_pid=child.pid;
  await run.waitForEvent(informational?"boundary_ready":"report_scene_ready");
  run.signalChild("SIGKILL");resources.exit=await run.waitForChildExit();
  const host=await run.startNextHost(()=>({text:"Only an explicitly resumed or released input reached this provider."}));resources.host=host.url;
  const proxy=await startViteProxy(host.url,"workspace");resources.proxy=proxy.baseUrl;
  try {await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);await expect(page.locator("html")).toHaveAttribute("data-theme",theme);await check(run,host.url);}
  finally {await page.goto("about:blank");closeAllConnections(proxy.server.httpServer);await proxy.server.close();resources.vite_closed=!proxy.server.httpServer?.listening;}
 });resources.restart_cleanup_completed=true;}
 finally {resources.workspace_removed=typeof resources.workspace==="string"&&!existsSync(resources.workspace);await writeFile(join(output,`report-resources-${theme}-${informational}.json`),JSON.stringify(resources,null,2));}
}

for(const theme of ["classic","notebook"] as const) {
 test(`${theme}: Agent report sources quote the exact interrupted task`,async({page})=>{
  await scene(page,theme,true,async(run,hostUrl)=>{
   await page.setViewportSize({width:1200,height:800});
   const data=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   const sources=data.reports.flatMap(report=>report.sections.flatMap(section=>section.items)).filter(item=>item.object_ids.agent_spawn_id);
   expect(sources.map(item=>item.kind)).toEqual(["owed_notice","interrupted_background_turn"]);
   for(const item of sources)expect(item.initiator.first_line).toBe("REOPEN-BACKGROUND-CHILD");
   await page.getByRole("button",{name:"Reopen reports",exact:true}).click();
   for(const item of sources) {
    const row=page.locator(`.reopen-report-item[data-kind="${item.kind}"][data-object-id="${item.object_id}"]`);
    await expect(row.locator(".reopen-report-intent")).toHaveText("REOPEN-BACKGROUND-CHILD");
   }
   await reviewShot(page,`issue-10-${theme}-1200`);
   expect(run.model!.requests).toHaveLength(0);
  });
 });
 test(`${theme}: unknown command opens its original process and moves to history only after confirmation`,async({page})=>{
  await scene(page,theme,false,async(run,hostUrl)=>{
   await page.setViewportSize({width:1200,height:800});
   const read=async()=>await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   const item=(await read()).reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(item=>item.kind==="unknown_operation")!;
   const processes=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/processes`)).json() as SessionProcessesDTO;
   const command=processes.processes.find(process=>process.process_ref===item.object_id)!;
   expect(command).toMatchObject({state:"unknown",end_reason:"host_restart"});
   await page.locator('.tree-title[data-tree-kind="captain"]').click();
   const row=page.locator(`.background-work-row[data-background-id="process:${command.operation_id}"]`);
   await expect(row).toBeVisible();
   expect(await row.locator(".background-work-state").innerText()).toBe("Outcome unknown after reopen");
   const summary=page.getByTestId("session-background-summary");
   await expect(summary.getByRole("button",{name:"1 command outcome unknown",exact:true})).toBeVisible();
   await expect(summary).not.toContainText("command needs attention");
   await reviewShot(page,`issue-2-${theme}-1200-before`);
   await row.locator(".background-work-title").click();
   await expect(page.locator('.async-shell-detail[data-process-state="unknown"]')).toBeVisible();
   await expect(page.getByTestId("process-confirm-ended")).toBeVisible();
   await expect(page.locator(".async-shell-detail")).toContainText(command.command);
   // The old host cannot observe this later exit. Confirm only after the real owned command ends.
   const pid=Number(readFileSync(join(run.workspaceRoot,".restart-pids/report-command.pid"),"utf8").split(/\s+/)[0]);
   await writeFile(join(run.workspaceRoot,"report-command-end"),"finish the real task-owned command");
   await expect.poll(()=>{try{process.kill(pid,0);return false;}catch{return true;}},{timeout:testTime(15_000)}).toBe(true);
   expect((await run.processes()).processes.find(process=>process.process_ref===command.process_ref)).toMatchObject({state:"unknown",end_reason:"host_restart"});
   const confirmation=page.waitForRequest(request=>request.method()==="POST"&&request.url().endsWith(`/operations/${encodeURIComponent(command.operation_id)}/shell-process/confirm-ended`));
   await page.getByTestId("process-confirm-ended").click();await confirmation;
   await expect(page.getByTestId("process-confirm-ended")).toHaveCount(0);
   expect((await run.processes()).processes.find(process=>process.process_ref===command.process_ref)).toMatchObject({state:"stopped",end_reason:"user_confirmed_ended",end_confirmation:"user_confirmed_ended"});
   await page.locator('.tree-title[data-tree-kind="captain"]').click();
   await expect(summary.getByRole("button",{name:"1 command outcome unknown",exact:true})).toHaveCount(0);
   await expect(row).toHaveCount(0);
   await page.locator('[data-tree-item-id="processes:ended"]').click();
   await expect(row).toBeVisible();await expect(row).toContainText("Confirmed ended by user");
   const confirmed=(await read()).reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(value=>value.kind===item.kind&&value.object_id===item.object_id)!;
   expect(confirmed.current.state).toBe("resolved");expect(confirmed.at_generation).toEqual(item.at_generation);
   await reviewShot(page,`issue-2-${theme}-1200-confirmed`);
   expect(run.model!.requests).toHaveLength(0);
  });
 });
 test(`${theme}: disabled report actions stay muted during refresh`,async({page})=>{
  await scene(page,theme,false,async()=>{
   await page.setViewportSize({width:1200,height:800});
   await page.locator(".reopen-report-compact").click();
   const report=page.locator(".reopen-report-document");
   await expect(report.getByRole("button",{name:"Send to Captain…",exact:true})).toBeEnabled();
   await expect(report.getByRole("button",{name:"Hand everything back",exact:true})).toBeEnabled();
   let release!:()=>void,refreshing=false;
   const held=new Promise<void>(resolve=>{release=resolve;});
   await page.route("**/reopen-reports?*",async route=>{
    refreshing=true;await held;await route.continue();
   });
   try {
    await report.locator('[data-kind="interrupted_turn"]').getByRole("button",{name:"Abandon",exact:true}).click();
    await expect.poll(()=>refreshing).toBe(true);
    for(const name of ["Send to Captain…","Hand everything back"]) {
     const button=report.getByRole("button",{name,exact:true});
     await expect(button).toBeDisabled();await button.hover({force:true});
     await expect(button).toHaveCSS("text-decoration-line","none");
     if(theme==="notebook") {
      const muted=await report.evaluate(element=>{
       const probe=document.createElement("span");probe.style.color="var(--color-muted)";element.append(probe);
       const color=getComputedStyle(probe).color;probe.remove();return color;
      });
      await expect(button).toHaveCSS("color",muted);
     }
    }
    await reviewShot(page,`issue-4-${theme}-1200`);
   } finally {release();await page.unrouteAll({behavior:"wait"});}
   await expect(report.getByRole("button",{name:"Send to Captain…",exact:true})).toBeEnabled();
  });
 });
 test(`${theme}: real reopening report separates frozen facts, copies server text, and resolves through existing controls`,async({page,context})=>{
  await scene(page,theme,false,async(run,hostUrl)=>{
   const read=async()=>await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   const before=await read(),items=before.reports.flatMap(report=>report.sections.flatMap(section=>section.items));
   expect(items.map(item=>item.kind)).toEqual(expect.arrayContaining(["interrupted_turn","paused_flow","interrupted_node","held_queue","unknown_operation","owed_notice"]));
   expect(run.model!.requests).toHaveLength(0);
   const count=items.filter(item=>item.current.state==="open").length;expect(count).toBeGreaterThan(0);
   const entry=page.locator(".reopen-report-compact");await expect(entry).toHaveText(`${count} report ${count===1?"item":"items"} · Open report`);await entry.click();
   const report=page.locator(".reopen-report-document");await expect(report.getByRole("heading",{name:"Reopen report",exact:true})).toBeVisible();
   await expect(report.locator(".reopen-report-total")).toHaveText(`${count} report ${count===1?"item needs":"items need"} your action.`);
   await expect(report).toContainText("Previous host was lost.");await expect(report).toContainText("At generation");await expect(report).toContainText("Now");
   await expect(report.locator('[data-kind="unknown_operation"]')).toContainText("Unknown.");
   await expect(report.locator('[data-kind="unknown_operation"]')).toHaveAttribute("data-state","informational");
   await expect(report.locator('[data-kind="unknown_operation"] dt').filter({hasText:/^Now$/}).locator("+ dd")).toHaveText("No end confirmation recorded.");
   for(const value of before.reports) {
    expect(value.copy_text).toContain("report items need your action.");
    expect(value.copy_text).toContain("Now: No end confirmation recorded.");
    expect(value.copy_text).toContain("external outcome unknown");
   }
   await page.setViewportSize({width:1200,height:800});await reviewShot(page,`issue-3-${theme}-1200`);
   await expect(report.locator('[data-kind="unknown_operation"]')).toContainText("no confirmation required");
   await expect(report.locator('[data-kind="unknown_operation"]').getByRole("button",{name:"Confirm it has ended",exact:true})).toHaveCount(0);
   // Generic command detail also supports calls that never had a tracked background process.
   await report.locator('[data-kind="unknown_operation"]').getByRole("button",{name:"Open command",exact:true}).click();
   await expect(page.locator(".operation-detail-page")).toBeVisible();await expect(page.locator(".operation-detail-page")).toContainText("report-command-end");
   if(theme==="classic") {
    await page.locator('.tree-title[data-tree-kind="captain"]').click();
    const toggle=page.locator('.tool-row-toggle[aria-expanded="false"]').first();await expect(toggle).toBeVisible();await toggle.click();
    await expect(page.locator('.tool-row[data-expanded="true"]').first()).toBeVisible();
    for(const width of [1440,1200]) {await page.setViewportSize({width,height:900});await reviewShot(page,`classic-${width}-captain-tool-expanded`);}
   }
   await openReportedProcess(page);
   await expect(page.getByTestId("process-owner-unknown")).toContainText("Confirmation is optional");
   await expect(page.getByTestId("process-confirm-ended")).toBeVisible();
   await entry.click();await expect(report).toBeVisible();
   await context.grantPermissions(["clipboard-read","clipboard-write"]);
   await report.getByRole("button",{name:"Copy as text",exact:true}).click();
   expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(before.reports[0]!.copy_text);
   await expect(report.getByRole("button",{name:"Copied",exact:true})).toBeVisible();
   await expect(report.locator('.reopen-report-copy [role="status"]')).toHaveClass("sr-only");
   await expect(report.getByRole("button",{name:"Copy as text",exact:true})).toBeVisible({timeout:testTime(3_000)});
   expect(run.model!.requests).toHaveLength(0);
   const turn=report.locator('[data-kind="interrupted_turn"]');await expect(turn).toHaveAttribute("data-state","open");
   await turn.getByRole("button",{name:"Abandon",exact:true}).click();
   await expect(turn).toHaveAttribute("data-state","resolved");await expect(turn).toContainText("Abandoned the interrupted reply");await expect(turn).toContainText("Handled by");
   await expect(turn).not.toHaveAttribute("open","");await expect(turn.locator(".reopen-report-item-body")).not.toBeVisible();
   await turn.locator(":scope > summary").click();await expect(turn.locator(".reopen-report-item-body")).toBeVisible();
   await turn.locator(":scope > summary").click();
   const after=await read();const old=items.find(item=>item.kind==="interrupted_turn")!;
   expect(after.reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(item=>item.kind===old.kind&&item.object_id===old.object_id)!.at_generation).toEqual(old.at_generation);
   const resolvedColor=await turn.evaluate(el=>getComputedStyle(el).color);
   expect(resolvedColor).toBe(await report.evaluate(el=>getComputedStyle(el).getPropertyValue("--color-muted").trim()).then(async token=>page.evaluate(value=>{const el=document.createElement("span");el.style.color=value;document.body.append(el);const color=getComputedStyle(el).color;el.remove();return color;},token)));
   await page.setViewportSize({width:1200,height:900});await report.locator('[data-kind="paused_flow"]').scrollIntoViewIfNeeded();
   await page.locator(".reopen-report-page").evaluate(el=>el.scrollTop=0);
   await page.screenshot({path:join(output,`reopen-report-${theme}.png`)});
   for(const width of [1440,1200]) {
    await page.setViewportSize({width,height:900});await page.locator(".reopen-report-page").evaluate(el=>el.scrollTop=0);
    await expect(report.locator(".reopen-report-heading")).toContainText(/\d+ report items? needs? your action\./);
    await expect(report.locator(".reopen-report-epoch-heading")).not.toContainText("unfinished items now.");
    const hint=await report.locator(".reopen-report-action-hint").boundingBox(),entryButton=await report.getByRole("button",{name:"Hand everything back",exact:true}).boundingBox();
    expect(hint!.y).toBeGreaterThanOrEqual(entryButton!.y+entryButton!.height);
    await reviewShot(page,`${theme}-${width}-reopen-report`);
    if(width===1200)await reviewShot(page,`e2e-reopen-report-${theme}`);
   }
   await page.locator(".reopen-report-page").evaluate(el=>el.scrollTop=el.scrollHeight);await page.screenshot({path:join(output,`reopen-report-${theme}-lower.png`)});await reviewShot(page,`e2e-reopen-report-${theme}-lower`);
   await page.setViewportSize({width:850,height:900});await page.locator(".reopen-report-page").evaluate(el=>el.scrollTop=0);await page.screenshot({path:join(output,`reopen-report-${theme}-narrow.png`)});expect(await report.evaluate(el=>el.scrollWidth>el.clientWidth+1)).toBe(false);
   expect(await report.locator(".reopen-report-item-actions").first().evaluate(el=>getComputedStyle(el).flexDirection)).toBe("row");
   // Release uses the existing queue transport. It never implies that the paused Flow was continued.
   const held=report.locator('[data-kind="held_queue"]').first();await held.getByRole("button",{name:"Release queue",exact:true}).click();await expect(held).toHaveAttribute("data-state","resolved");await expect(held).toContainText("Released the queue");
   await expect(report.locator('[data-kind="paused_flow"]')).toHaveAttribute("data-state","open");
   expect((await read()).reports[0]!.sections.flatMap(section=>section.items).find(item=>item.kind==="unknown_operation")!.at_generation.external_outcome).toBe("unknown");
   // Only confirm an actually ended command. The old host cannot observe its later exit.
   const pid=Number(readFileSync(join(run.workspaceRoot,".restart-pids/report-command.pid"),"utf8").split(/\s+/)[0]);
   await writeFile(join(run.workspaceRoot,"report-command-end"),"finish the real task-owned command");
   await expect.poll(()=>{try{process.kill(pid,0);return false;}catch{return true;}},{timeout:testTime(15_000)}).toBe(true);
   const operation=report.locator('[data-kind="unknown_operation"]');
   await openReportedProcess(page);
   await page.getByTestId("process-confirm-ended").click();
   await expect(page.getByTestId("process-confirm-ended")).toHaveCount(0);
   await entry.click();
   await expect(operation).toHaveAttribute("data-state","resolved");await expect(operation).toContainText("Confirmed the command has ended");await expect(operation).toContainText("Unknown.");
   await report.locator('[data-kind="paused_flow"]').getByRole("button",{name:"Stop FlowRun",exact:true}).click();
   await expect(report.locator('[data-kind="paused_flow"]')).toHaveAttribute("data-state","resolved");await expect(report.locator('[data-kind="interrupted_node"]')).toHaveAttribute("data-state","resolved");
   await expect(page.locator(".reopen-report-compact")).toHaveText("Reopen reports");
   await writeFile(join(output,`report-acceptance-${theme}.json`),JSON.stringify({before,after:await read(),copied_exact:true,resolved_color:resolvedColor},null,2));
  });
 });
 test(`${theme}: informational-only reopening has a quiet report link and no attention card`,async({page})=>{
  await scene(page,theme,true,async(ignoredRun,hostUrl)=>{
   const data=await(await fetch(`${hostUrl}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   const items=data.reports.flatMap(report=>report.sections.flatMap(section=>section.items));expect(items.length).toBeGreaterThan(0);expect(items.every(item=>item.current.state!=="open")).toBe(true);
   await expect(page.getByRole("button",{name:"Reopen reports",exact:true})).toBeVisible();await expect(page.locator(".reopen-report-entry")).toHaveCount(0);
   await page.getByRole("button",{name:"Reopen reports",exact:true}).click();await expect(page.locator(".reopen-report-document")).toContainText("No actions required in this report.");await expect(page.locator(".reopen-report-entry")).toHaveCount(0);
   for(const report of data.reports)expect(report.copy_text).toContain("No actions required in this report.");
  });
 });
}

for(const theme of ["classic","notebook"] as const) test(`${theme}: real host loss, preview exclusion, refusal, failed step Retry and hand-back receipt`,async({page})=>{
 await mkdir(output,{recursive:true});
 await page.addInitScript(value=>localStorage.setItem("nimblings:theme",value),theme);
 await page.addInitScript(()=>window.addEventListener("error",event=>{if(event.message.startsWith("ResizeObserver loop")){event.preventDefault();event.stopImmediatePropagation();}},true));
 const resources:Record<string,unknown>={theme,live_provider_calls:false};
 try {await withRestartHost("reopen-hand-back-page",async run=>{
  resources.workspace=run.workspaceRoot;run.startChild();resources.child=await run.waitForEvent("host_started");await run.waitForEvent("report_scene_ready");
  run.signalChild("SIGKILL");resources.exit=await run.waitForChildExit();expect(resources.exit).toMatchObject({signal:"SIGKILL"});
  const host=await run.startNextHost(call=>call.request.provenance?.node_run_id ? {tools:[{tool_call_id:"finish_node",tool_id:"tool:ai_node.complete",arguments_json:{text:"The selected Flow was continued."}}]} : {text:"Received this conversation's hand-back; no command was repeated."});
  const read=async()=>await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
  const before=await read(),items=before.reports.flatMap(report=>report.sections.flatMap(section=>section.items));
  expect(items.map(item=>item.kind)).toEqual(expect.arrayContaining(["interrupted_turn","unknown_operation","paused_flow","held_queue"]));
  const teammate=before.reports.flatMap(report=>report.sections).find(section=>section.actor.actor_kind==="teammate")!;
  expect(teammate.items.some(item=>item.kind==="unknown_operation")).toBe(true);expect(teammate.items.some(item=>item.kind==="interrupted_turn")).toBe(false);
  const proxy=await startViteProxy(host.url,"workspace");
  try {
   await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);await expect(page.locator("html")).toHaveAttribute("data-theme",theme);
   await page.locator(".reopen-report-compact").click();
   const report=page.locator(".reopen-report-document"),launch=report.getByRole("button",{name:"Hand everything back",exact:true});
   await launch.click();const dialog=page.getByRole("dialog",{name:"Hand everything back"});
   await expect(dialog.getByRole("button",{name:"Confirm hand-back"})).toBeEnabled();expect(run.model!.requests).toHaveLength(0);
   await expect(dialog.getByRole("heading",{name:"Hand everything back",exact:true})).toBeFocused();
   await dialog.getByLabel("Paused FlowRun",{exact:false}).uncheck();await expect(dialog.getByLabel("Interrupted node",{exact:false})).not.toBeChecked();await expect(dialog.getByLabel("Interrupted node",{exact:false})).toBeDisabled();
   await dialog.getByLabel("Paused FlowRun",{exact:false}).check();await expect(dialog.getByLabel("Interrupted node",{exact:false})).toBeChecked();
   await dialog.getByLabel("Queue on hold",{exact:false}).uncheck();await expect(dialog.locator(".reopen-handback-counts")).not.toContainText(/releases \d+ Holds?/i);
   await dialog.getByLabel("Queue on hold",{exact:false}).check();await expect(dialog.locator(".reopen-handback-counts")).toContainText(/releases 1 Hold/i);
   await dialog.getByLabel("Queue on hold",{exact:false}).uncheck();await expect(dialog.locator(".reopen-handback-counts")).not.toContainText(/releases \d+ Holds?/i);
   await dialog.getByLabel("Optional note",{exact:false}).fill("Please check effects before repeating any external command.");

   await expect(dialog.getByText("Notice for the command above",{exact:true})).toBeVisible();
   await expect(dialog.locator(".reopen-handback-counts")).toContainText("up to");
   await expect(dialog.locator(".reopen-handback-counts [role=tooltip]")).not.toBeVisible();
   await dialog.locator(".reopen-handback-counts").focus();await expect(dialog.locator(".reopen-handback-counts [role=tooltip]")).toBeVisible();
   await expect(dialog.locator(".reopen-handback-counts [role=tooltip]")).toContainText("Captain 1");
   await dialog.getByRole("heading",{name:"Hand everything back",exact:true}).focus();
   for(const width of [1440,1200]) {
    await page.setViewportSize({width,height:900});await dialog.locator(".reopen-handback-scroll").evaluate(el=>el.scrollTop=0);
    const footer=dialog.locator(".reopen-handback-footer"),before=await footer.boundingBox();expect(before).not.toBeNull();expect(before!.y+before!.height).toBeLessThanOrEqual(900);
    await expect(dialog.getByRole("button",{name:"Confirm hand-back"})).toBeInViewport();
    await dialog.locator(".reopen-handback-scroll").evaluate(el=>el.scrollTop=el.scrollHeight);
    expect((await footer.boundingBox())!.y).toBeCloseTo(before!.y,0);
    await dialog.locator(".reopen-handback-scroll").evaluate(el=>el.scrollTop=0);
    await reviewShot(page,`e2e-handback-${theme}-preview${width===1440?"-1440":""}`);
   }
   await page.screenshot({path:join(output,`handback-${theme}-preview.png`)});
   await page.setViewportSize({width:850,height:900});expect(await dialog.evaluate(el=>el.scrollWidth>el.clientWidth+1)).toBe(false);
   await dialog.evaluate(el=>el.scrollTop=0);await page.screenshot({path:join(output,`handback-${theme}-preview-narrow.png`)});
   // A real Session control races the already-read preview. The POST must display its server refusal.
   await sessionControl(host,"pause",0,"page_handback_pause");
   await dialog.getByRole("button",{name:"Confirm hand-back"}).click();
   await expect(dialog.getByRole("alert").filter({hasText:"The Session is paused; continue it before handing work back."}).first()).toBeVisible();
   expect(run.model!.requests).toHaveLength(0);await page.screenshot({path:join(output,`handback-${theme}-refused.png`)});
   await dialog.getByRole("button",{name:"Cancel",exact:true}).click();await expect(launch).toBeFocused();
   await sessionControl(host,"continue",1,"page_handback_continue");
   await launch.click();await expect(dialog.getByRole("button",{name:"Confirm hand-back"})).toBeEnabled();
   await dialog.getByLabel("Queue on hold",{exact:false}).uncheck();await expect(dialog.locator(".reopen-handback-counts")).not.toContainText(/releases \d+ Holds?/i);
   await dialog.getByLabel("Optional note",{exact:false}).fill("Please check effects before repeating any external command.");
   // One transaction failure, not a forged response or fact. The real executor catches it and records the failed step.
   const db=host.db!, original=db.transactionImmediate!.bind(db);let injected=false;
   db.transactionImmediate=callback=>{
    const row=db.sqlite.prepare("SELECT scope_json FROM reopen_handback_actions ORDER BY requested_at DESC LIMIT 1").get() as {scope_json:string}|null;
    if(!injected&&row){const scope=JSON.parse(row.scope_json) as HandBackAction["scope"];const done=db.sqlite.prepare("SELECT COUNT(*) AS n FROM reopen_handback_steps WHERE result='done'").get() as {n:number};
     if(done.n===scope.steps.filter(step=>step.stage==="handoff").length){injected=true;throw Error("Task-owned transient failure before Resume; Retry is safe.");}}
    return original(callback);
   };
   const applied=page.waitForResponse(response=>response.url().endsWith("/reopen-reports/hand-back")&&response.request().method()==="POST");
   try {await dialog.getByRole("button",{name:"Confirm hand-back"}).click();await applied;} finally {db.transactionImmediate=original;}
   const results=report.getByRole("region",{name:"Hand-back results"});
   await expect(results.locator('[data-step-result="failed"]')).toContainText("Task-owned transient failure");expect(injected).toBe(true);
   await expect(results.locator('[data-step-result="failed"]')).toBeVisible();await expect(results).toContainText(/\d+ of \d+ steps failed/);
   const first=await(await applied).json() as {action:HandBackAction};
   await expect(report.locator('[data-kind="held_queue"]')).toHaveAttribute("data-state","open");
   await page.screenshot({path:join(output,`handback-${theme}-failed.png`)});
   const retried=page.waitForResponse(response=>response.url().endsWith(`/hand-back/${first.action.action_id}/retry`));
   await results.getByRole("button",{name:"Retry",exact:true}).click();const second=await(await retried).json() as {action:HandBackAction};
   expect(second.action.steps.filter(step=>step.result==="failed")).toHaveLength(0);
   for(const successful of first.action.steps.filter(step=>step.result==="done")) expect(second.action.steps.find(step=>step.step_key===successful.step_key)).toEqual(successful);
   await expect(results.locator('[data-step-result="failed"]')).toHaveCount(0);
   await expect(results).toContainText(/All \d+ steps done\./);await expect(results.locator(".reopen-handback-completed")).not.toHaveAttribute("open","");
   await expect(results.locator(".reopen-handback-completed ol")).not.toBeVisible();
   await expect(report.locator('[data-kind="interrupted_turn"]')).toContainText("Handed back by you at");
   const lost=report.locator('[data-kind="unknown_operation"]');await expect(lost).toHaveAttribute("data-handed-back","true");await expect(lost).toContainText("Unknown.");await expect(lost).toHaveAttribute("data-state","informational");
   await expect(report.locator('[data-kind="held_queue"]')).not.toHaveAttribute("data-handed-back","true");
   await expect.poll(()=>run.model!.requests.filter(call=>call.request.provenance?.conversation_id===teammate.conversation_id).length,{timeout:testTime(15_000)}).toBeGreaterThan(0);
   const after=await read();for(const old of items) expect(after.reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(item=>item.kind===old.kind&&item.object_id===old.object_id)!.at_generation).toEqual(old.at_generation);
   const covered=after.reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(item=>item.kind==="unknown_operation")!;
   expect(covered.current.resolved_by).toMatchObject({handed_back:{action_id:second.action.action_id}});
   const independent=await page.context().browser()!.newContext();
   try {
    await independent.addInitScript(value=>localStorage.setItem("nimblings:theme",value),theme);
    const fresh=await independent.newPage();await fresh.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);
    await fresh.getByRole("button",{name:"Open report",exact:false}).click();
    const restored=fresh.locator('.reopen-report-item[data-kind="unknown_operation"]');
    await expect(restored).toHaveAttribute("data-handed-back","true");await expect(restored).toContainText("Handed back by you at");
    await expect(restored).not.toContainText("Handed back by Captain");
    await expect(restored).toHaveAttribute("data-state","informational");await expect(restored).toContainText("Unknown.");
    expect(await fresh.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith("nimblings:reopen-hand-back:")))).toEqual([]);
   } finally {await independent.close();}
   await page.setViewportSize({width:1200,height:900});await page.locator(".reopen-report-page").evaluate(el=>el.scrollTop=0);await page.screenshot({path:join(output,`handback-${theme}-results.png`)});await reviewShot(page,`e2e-handback-${theme}-results`);
   await lost.scrollIntoViewIfNeeded();await page.screenshot({path:join(output,`handback-${theme}-receipt.png`)});await reviewShot(page,`e2e-handback-${theme}-receipt`);
   const color=await lost.evaluate(el=>getComputedStyle(el).color);const expected=await lost.evaluate(el=>{const span=document.createElement("span");span.style.color="var(--color-muted)";el.append(span);const color=getComputedStyle(span).color;span.remove();return color;});expect(color).toBe(expected);
   await page.reload();await page.locator(".reopen-report-compact").click();await expect(page.locator('.reopen-report-item[data-kind="unknown_operation"]')).toContainText("Handed back by you at");
   await writeFile(join(output,`handback-${theme}-acceptance.json`),JSON.stringify({before,after,first,second,transient_transaction_failure:true,muted_color:color},null,2));
  } finally {await page.goto("about:blank");closeAllConnections(proxy.server.httpServer);await proxy.server.close();resources.vite_closed=!proxy.server.httpServer?.listening;}
 });resources.restart_cleanup_completed=true;}
 finally {resources.workspace_removed=typeof resources.workspace==="string"&&!existsSync(resources.workspace);await writeFile(join(output,`handback-${theme}-resources.json`),JSON.stringify(resources,null,2));}
});

// Task 94: only the model is scripted. Inputs, frozen attachments, ToolInvocations and report decisions use product paths.
for (const theme of ["classic", "notebook"] as const) {
 for (const choice of ["abandon_and_send", "resume_with_report"] as const) test(`${theme}: send report with notes and ${choice}`, async ({ page }) => {
  await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
  await withRestartHost("reopen-hand-back-page", async run => {
   run.startChild(); await run.waitForEvent("report_scene_ready"); run.signalChild("SIGKILL"); expect((await run.waitForChildExit()).signal).toBe("SIGKILL");
   let resolveSent = false;
   const analysis = choice === "resume_with_report";
   const host = await run.startNextHost(call => {
    if (call.actorId === "actor_captain" && !resolveSent) {
     resolveSent = true;
     const row = host.db!.sqlite.prepare("SELECT item.json_body FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id WHERE command.command_type='captain.send_message' AND json_type(item.json_body,'$.parts')='array' ORDER BY command.queue_seq DESC LIMIT 1").get() as { json_body: string };
     const report = JSON.parse(row.json_body).parts.find((part: {type:string}) => part.type === "restart_report") as { members: Array<{item:string;kind:string}> };
     const information = report.members.find(member => member.kind === "unknown_operation")!;
     const flowRun = report.members.find(member => member.kind === "paused_flow")!;
     return { tools: [{ tool_call_id: "page_resolve", tool_id: "tool:restart.resolve", arguments_json: { items: [{ item: information.item, action: "hand_back", note: "Inspect the command effects." }, { item: flowRun.item, action: "leave", note: "Check the Flow before continuing." }] } }] };
    }
    return { text: analysis ? "Analysis complete. No report actions were taken." : "The report decisions are recorded." };
   });
   const proxy = await startViteProxy(host.url, "workspace");
   try {
    await mkdir(output, {recursive:true}); await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator(".reopen-report-compact").click();
    await page.getByRole("button", {name:"Send to Captain…",exact:true}).click();
    const composer = page.locator(".captain-conversation-composer");
    await expect(composer.locator(".restart-report-attachment")).toContainText("unfinished");
    await expect(composer.getByLabel("Analyze only — don't act yet", {exact:true})).not.toBeChecked();
    await expect(composer.getByLabel("Abandon that turn and send report", {exact:true})).toBeChecked();
    await expect(composer.locator(".restart-report-options")).toContainText("Keep the background command and finish this reply");
    await composer.locator("textarea").first().fill("Before the report: preserve this note.");
    await composer.locator("textarea").last().fill("After the report: check external effects.");
    if (analysis) { await composer.getByLabel("Analyze only — don't act yet", {exact:true}).check(); await composer.getByLabel("Resume that turn with report as continuation instructions", {exact:true}).check(); }
    await page.setViewportSize({width:1200,height:900}); await page.screenshot({path:join(output,`send-${theme}-${choice}.png`)});
    await page.setViewportSize({width:850,height:900}); expect(await composer.evaluate(el=>el.scrollWidth>el.clientWidth+1)).toBe(false);
    await page.screenshot({path:join(output,`send-${theme}-${choice}-narrow.png`)});
    const sent = page.waitForResponse(response => response.url().endsWith("/captain-turns") && response.request().method() === "POST");
    await composer.getByRole("button", {name:"Send",exact:true}).click(); const response = await sent;
    expect(response.ok()).toBe(true);
    const payload = response.request().postDataJSON().payload;
    expect(payload.captain_pending_turn.choice).toBe(choice);
    expect(payload.input_content.parts).toEqual([{type:"text",text:"Before the report: preserve this note."},{type:"restart_report",report_ids:expect.any(Array),analysis_only:analysis},{type:"text",text:"After the report: check external effects."}]);
    await expect.poll(()=>run.model!.requests.filter(call=>call.actorId==="actor_captain").length,{timeout:testTime(15_000)}).toBeGreaterThanOrEqual(2);
    const accepted = host.db!.sqlite.prepare("SELECT item.json_body,command.applied_turn_id FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id WHERE command.client_command_id=?").get(response.request().postDataJSON().client_command_id) as {json_body:string;applied_turn_id:string};
    const frozen = JSON.parse(accepted.json_body).parts.find((part:{type:string})=>part.type==="restart_report") as {text:string;analysis_only:boolean};
    const calls = run.model!.requests.filter(call=>call.turnId===accepted.applied_turn_id);
    expect(calls[0]!.request.input.map(item=>item.text).join("\n")).toContain(frozen.text);
    expect(calls[0]!.request.input.map(item=>item.text).join("\n")).toContain("After the report: check external effects.");
    if (analysis) expect(calls[1]!.request.input.map(item=>item.text).join("\n")).toContain("only asked for analysis");
    // Read the same receipt and Message endpoints as the page; the target is the old
    // interrupted Turn, while effect.turn_id and applied_inputs identify the resumed Turn.
    const clientId=response.request().postDataJSON().client_command_id;
    const receipt=await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/commands/by-client/${clientId}?conversation_id=conversation_captain`)).json();
    expect(receipt.status).toBe("found");expect(receipt.command.command_status).toBe("applied");
    expect(receipt.command.target.captain_pending_choice).toBe(choice);
    expect(receipt.command.effect).toMatchObject({kind:"turn",turn_id:accepted.applied_turn_id});
    const message=await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/messages/${receipt.command.target.input_item_id}`)).json();
    expect(message.status).toBe("ok");expect(message.body.parts).toEqual(JSON.parse(accepted.json_body).parts);
    let frozenRenderedText: string|undefined;
    const assertFrozenCard=async()=>{
     const cards=page.locator(".message-list .ordered-input-content .restart-report-attachment");
     await expect(cards).toHaveCount(1);const card=cards.first();await expect(card).toBeVisible();
     await card.locator("summary").click();await expect(card).toContainText("Report frozen when this message was accepted.");
     await expect(card.locator(".restart-report-text")).toContainText(frozen.text.split("\n").find(line=>line.trim())!);
     const content=card.locator("..");await expect(content).toContainText("Before the report: preserve this note.");await expect(content).toContainText("After the report: check external effects.");
     const order=await content.evaluate(el=>el.textContent!);expect(order.indexOf("Before the report:")).toBeLessThan(order.indexOf("Reopen report"));expect(order.indexOf("Reopen report")).toBeLessThan(order.indexOf("After the report:"));
     await expect(page.locator(".accepted-report-continuation")).toHaveCount(0);
     await expect(page.getByText("Reopen report accepted for the interrupted reply.",{exact:true})).toHaveCount(0);
     const renderedText=await card.locator(".restart-report-text").innerText();
     if(frozenRenderedText!==undefined)expect(renderedText).toBe(frozenRenderedText);else frozenRenderedText=renderedText;
     await card.locator("summary").scrollIntoViewIfNeeded();
    };
    await assertFrozenCard();
    await page.screenshot({path:join(output,`sent-${theme}-${choice}.png`)});
    await page.locator(".reopen-report-compact").click();
    const report = page.locator(".reopen-report-document");
    if (analysis) { await expect(report).not.toContainText("Left for you by Captain"); await expect(report).not.toContainText("Handed back by Captain"); }
    else { await expect(report.locator('[data-kind="unknown_operation"]')).toContainText("Handed back by Captain at"); await expect(report.locator('[data-kind="paused_flow"]')).toContainText("Left for you by Captain: Check the Flow before continuing."); await expect(report.locator('[data-kind="paused_flow"]')).toHaveAttribute("data-state","open"); }
    await page.screenshot({path:join(output,`decisions-${theme}-${choice}.png`)});
    await page.reload();await page.locator('.tree-title[data-tree-kind="captain"]').click();await assertFrozenCard();
    const refreshed=await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/conversations/conversation_captain?paging=actual`)).json();
    const owningTurn=refreshed.recent_turns.find((turn:{turn_id:string})=>turn.turn_id===accepted.applied_turn_id);
    const carrier=analysis?owningTurn.applied_inputs.find((item:{item_id:string})=>item.item_id===message.item_id):owningTurn.input_item;
    expect(carrier.body.parts).toEqual(message.body.parts);
    await page.screenshot({path:join(output,`refreshed-${theme}-${choice}.png`)});
    await page.locator(".reopen-report-compact").click();
    if (!analysis) await expect(page.locator('[data-kind="paused_flow"]')).toContainText("Left for you by Captain: Check the Flow before continuing.");
   } finally { await page.goto("about:blank"); closeAllConnections(proxy.server.httpServer); await proxy.server.close(); }
  });
 });
 test(`${theme}: a busy Captain queues its report without Guide and a Teammate can attach the report`, async ({page}) => {
  await page.addInitScript(value=>localStorage.setItem("nimblings:theme",value),theme);
  await withRestartHost("reopen-hand-back-page",async run=>{
   run.startChild();await run.waitForEvent("report_scene_ready");run.signalChild("SIGKILL");await run.waitForChildExit();
   let finishCaptain: (()=>void)|undefined, captainHeld=false, teammateResolved=false;
   const host=await run.startNextHost(async call=>{
    if(call.actorId==="actor_captain"&&!captainHeld){captainHeld=true;await new Promise<void>(resolve=>{finishCaptain=resolve;call.cancellation?.onAbort(()=>resolve());});return {text:"The interrupted reply is complete."};}
    if(call.actorId!=="actor_captain"&&!teammateResolved){teammateResolved=true;const row=host.db!.sqlite.prepare("SELECT item.json_body FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id WHERE command.command_type='ainode.send_message' AND json_type(item.json_body,'$.parts')='array' ORDER BY command.queue_seq DESC LIMIT 1").get() as {json_body:string};const report=JSON.parse(row.json_body).parts.find((part:{type:string})=>part.type==="restart_report");return {tools:[{tool_call_id:"teammate_flow_refusal",tool_id:"tool:restart.resolve",arguments_json:{items:[{item:report.members.find((member:{kind:string})=>member.kind==="paused_flow").item,action:"hand_back"}]}}]};}
    return {text:"The report is visible in this conversation."};
   });
   const proxy=await startViteProxy(host.url,"workspace");
   try{
    await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);await page.locator('.tree-title[data-tree-kind="captain"]').click();
    await page.locator('.captain-conversation-composer [data-control-action="resume"]').click();await expect.poll(()=>captainHeld,{timeout:testTime(15_000)}).toBe(true);
    // More than Conversation's 40 queued inputs: the attachment must come from Queue's second page.
    for(let index=0;index<41;index++){
     const queued=await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/captain-turns`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({client_command_id:`deep_queue_${theme}_${index}`,payload:{message_text:`Ordinary queued message ${index}`,conversation_id:"conversation_captain",requested_by:{actor_id:"actor_captain",conversation_id:"conversation_captain"}}})});
     expect(queued.ok,await queued.text()).toBe(true);
    }
    const composer=page.locator(".captain-conversation-composer");await composer.getByRole("button",{name:"Attach report",exact:true}).click();
    await composer.locator("textarea").first().fill("Please read this after your current reply.");
    const sent=page.waitForResponse(response=>response.url().endsWith("/captain-turns")&&response.request().method()==="POST");await composer.getByRole("button",{name:"Send",exact:true}).click();const response=await sent;expect(response.ok()).toBe(true);
    const commandId=(await response.json()).command_id;
    const conversation=await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/conversations/conversation_captain?paging=actual`)).json();
    expect(conversation.has_more_queued_inputs).toBe(true);expect(conversation.queued_inputs.some((input:{command_id:string})=>input.command_id===commandId)).toBe(false);
    await page.reload();await page.locator('.tree-title[data-tree-kind="captain"]').click();
    const firstQueue=await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/queue?queue_scope=conversation%3Aconversation_captain`)).json();
    expect(firstQueue.page.has_more).toBe(true);expect(firstQueue.items.some((item:{command_id:string})=>item.command_id===commandId)).toBe(false);
    const nextQueue=await(await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/queue?queue_scope=conversation%3Aconversation_captain&cursor=${encodeURIComponent(firstQueue.page.next_cursor)}`)).json();
    const queued=nextQueue.items.find((item:{command_id:string})=>item.command_id===commandId);expect(queued.preview_parts.some((part:{type:string})=>part.type==="restart_report")).toBe(true);
    await page.getByRole("button",{name:"Load more queued inputs",exact:true}).click();
    const row=page.locator(`.managed-queue-item[data-command-id="${commandId}"]`);await expect(row).toContainText("Reopen report");await expect(row.getByRole("button",{name:"Guide",exact:true})).toHaveCount(0);
    const refusal="A reopen report must start a new Turn as a new message. Wait for it to reach the front of the queue, or choose Run now.";await expect(row).toContainText(refusal);
    const queue=nextQueue;
    const guide=await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/queue/guide`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({client_command_id:`page_refused_${theme}`,payload:{queue_scope:"conversation:conversation_captain",target_command_id:commandId,expected_input_item_id:queued.input_item_id,expected_snapshot_event_seq:queue.snapshot_event_seq,expected_turn_id:run.model!.requests.find(call=>call.actorId==="actor_captain")!.turnId,requested_by:{actor_id:"actor_captain",conversation_id:"conversation_captain"}}})});const refused=await guide.text();expect(refused).toContain("restart_report_requires_new_turn");expect(refused).toContain(refusal);
    await expect(row.getByRole("button",{name:"Edit",exact:true})).toHaveCount(0);await row.scrollIntoViewIfNeeded();await expect(row).toBeVisible();
    await page.screenshot({path:join(output,`queued-report-${theme}.png`)});
    await page.locator('.tree-title[data-tree-kind="teammate"]').filter({hasText:"Observer"}).click();
    const teammate=page.locator(".agent-message-composer");await teammate.getByRole("button",{name:"Attach report",exact:true}).click();await teammate.locator("textarea").first().fill("Review this report in your own conversation.");
    await page.screenshot({path:join(output,`teammate-report-${theme}.png`)});
    const agentSent=page.waitForResponse(response=>response.url().endsWith("/agent-messages")&&response.request().method()==="POST");await teammate.getByRole("button",{name:"Send",exact:true}).click();expect((await agentSent).ok()).toBe(true);
    await expect.poll(()=>run.model!.requests.filter(call=>call.actorId!=="actor_captain").length,{timeout:testTime(15_000)}).toBeGreaterThanOrEqual(2);
    const teammateCalls=run.model!.requests.filter(call=>call.actorId!=="actor_captain");expect(teammateCalls[1]!.request.input.map(item=>item.text).join("\n")).toContain("restart_flow_captain_only");
   }finally{finishCaptain?.();await page.goto("about:blank");closeAllConnections(proxy.server.httpServer);await proxy.server.close();}
  });
 });
}

for (const options of [
 { note: "Before the report: inspect effects.", analysis_only: false, pending_captain: "abandon_and_send" },
 { note: "Before the report: analyze first.", analysis_only: true, pending_captain: "resume_with_report" },
 { analysis_only: false, pending_captain: "abandon_and_send" },
] as const) test(`Replay report sends actual ordered parts: ${options.pending_captain}, analysis=${options.analysis_only}, note=${"note" in options}`, async ({ page }) => {
 await page.addInitScript(() => window.addEventListener("error", event => {
  if (event.message.startsWith("ResizeObserver loop")) { event.preventDefault(); event.stopImmediatePropagation(); }
 }, true));
 await withRestartHost("reopen-hand-back-page", async run => {
  run.startChild(); await run.waitForEvent("report_scene_ready"); run.signalChild("SIGKILL");
  expect((await run.waitForChildExit()).signal).toBe("SIGKILL");
  const host = await run.startNextHost(() => ({ text: "Explicit report received." }));
  const proxy = await startViteProxy(host.url, "workspace");
  try {
   const reports = await (await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/reopen-reports?include_resolved=true`)).json() as SessionReopenReportsDTO;
   expect(reports.reports).toHaveLength(1);
   const report = reports.reports[0]!;
   const pending = report.sections.filter(section => section.actor.actor_kind === "captain").flatMap(section => section.items)
    .filter(item => item.kind === "interrupted_turn" && item.current.state === "open");
   expect(pending).toHaveLength(1);
   const parts = [...("note" in options ? [{ type: "text", text: options.note }] : []), { type: "restart_report", report_ids: [report.report_id], analysis_only: options.analysis_only }];
   const captainPending = { turn_id: pending[0]!.object_ids.turn_id, expected_retryable_event_seq: pending[0]!.boundary_ref.event_seq, choice: options.pending_captain };
   const normalized: AppServerRequest = { method: "POST", path: `/sessions/${RESTART_SESSION_ID}/captain-turns`, body: {
    client_command_id: "normalized-report", payload: { conversation_id: "conversation_captain", input_content: { parts }, captain_pending_turn: captainPending, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
   } };
   const action = parseWebUIActions(JSON.stringify({ action_id: "send-report", kind: "reopen_report.send_to_captain", target: { ref: { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 } }, payload: options, wait_for: { kind: "command.result", status: "accepted" }, timeout_ms: testTime(5000) }))[0]!;
   await page.goto(`${proxy.baseUrl}/ui?session=${RESTART_SESSION_ID}`);
   await page.locator('.tree-title[data-tree-kind="captain"]').click();
   const composer = page.locator(".captain-conversation-composer");
   await composer.getByRole("button", { name: "Attach report", exact: true }).click();
   await expect(composer.locator("textarea")).toHaveCount(2);
   await expect(composer.locator("textarea").fill("ambiguous")).rejects.toThrow(/strict mode violation/);
   await composer.getByRole("button", { name: "Remove report", exact: true }).click();
   await expect(composer.locator("textarea")).toHaveCount(1);
   const dispatched: AppServerRequest[] = [];
   const result = await executeExtendedVisibleCommand({ page, action, request: normalized,
    open_captain: async () => { await page.locator('.tree-title[data-tree-kind="captain"]').click(); await expect(page.locator(".captain-conversation-composer")).toBeVisible(); },
    execute: async request => { throw new Error(`Unexpected direct request ${request.path}`); },
    observe_dispatch: request => dispatched.push(request),
   });
   expect(result).toMatchObject({ status: "accepted" });
   expect(dispatched).toHaveLength(1);
   expect((dispatched[0]!.body as { payload: object }).payload).toMatchObject({ input_content: { parts }, captain_pending_turn: captainPending });
   await expect.poll(() => run.model!.requests.filter(call => call.actorId === "actor_captain").length, { timeout: testTime(15_000) }).toBeGreaterThan(0);
  } finally { await page.goto("about:blank"); closeAllConnections(proxy.server.httpServer); await proxy.server.close(); }
 });
});
