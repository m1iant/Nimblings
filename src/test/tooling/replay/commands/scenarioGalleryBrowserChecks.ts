import { expect, type Page } from "@playwright/test";
import type { FlowRunPageDTO } from "../../../../server";
import type { ScenarioActionResult } from "../engine/runtime";
import type { WebUIAction } from "../webuiActionSchema";
import { readScenarioFlow } from "../../../support/e2e/scenarioCurrentPresentation.support";

type Capture = (name: string) => Promise<void>;
const flowTree = (page: Page, id: string) => page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`flow-run:${id}`)}]`);
async function openFlow(page: Page, state: ScenarioActionResult) {
  const id = state.graphs.find(graph => graph.flow_run_id)?.flow_run_id;
  if (!id || !state.session_id) throw new Error("Gallery has no actual Session/FlowRun");
  await flowTree(page,id).click();
  await expect(page.locator(".flow-run-state-page")).toBeVisible();
  return readScenarioFlow(page,new URL(page.url()).origin,state.session_id,id);
}
async function selectNode(page: Page, flowRun: FlowRunPageDTO, id: string, occurrence: number) {
  const visit = flowRun.presentation?.visits.filter(v => v.graph_node_id === id)[occurrence];
  if (!visit) throw new Error(`Gallery has no native visit ${id}/${occurrence}`);
  const fit = page.getByRole("button",{name:"Fit the whole FlowRun",exact:true});
  if (await fit.isEnabled()) await fit.click();
  await page.locator(`.flow-chart-seg[data-visit-id=${JSON.stringify(visit.visit_id)}]`).last().click();
  return page.locator(`.flow-step-detail[data-visit-id=${JSON.stringify(visit.visit_id)}]`);
}

/** Screenshots are taken only after asserting actual product DTOs and rendered native controls. */
export async function checkGalleryAction(page: Page, action: WebUIAction, state: ScenarioActionResult, capture: Capture, observe: (value: unknown) => void) {
  if (action.action_id === "graph-run-01" || action.action_id === "gallery-input-answer-01") {
    const flowRun=await openFlow(page,state);
    expect(flowRun.flow_status).toBe("paused");
    await expect(page.getByRole("button",{name:"Continue",exact:true})).toBeVisible();
    if (action.action_id === "gallery-input-answer-01") await expect(page.getByRole("button",{name:"Continue",exact:true})).toBeEnabled();
    await capture(action.kind === "graph.run.start" ? "gallery-reopened-paused" : "gallery-reopened-answer-needs-continue");
    observe({galleryReopened:flowRun.flow_run_id,status:flowRun.flow_status,action:action.action_id});
  }
  if (action.action_id === "gallery-queue-integration-guidance-01") {
    const flowRun=await openFlow(page,state);
    expect(flowRun.flow_status).toBe("waiting_input");
    observe({galleryQuestionRead:flowRun.flow_run_id,inputs:flowRun.presentation?.input_requests,blocked:flowRun.presentation?.blocked_ai_nodes});
    expect(flowRun.nodes.filter(n=>n.graph_node_id==="review_visual_1").map(n=>n.status)).toEqual(["succeeded"]);
    expect(flowRun.nodes.filter(n=>n.graph_node_id==="review_qa_1").map(n=>n.status)).toEqual(["failed"]);
    const attention=page.getByRole("region",{name:"AINodes needing attention",exact:true});
    await expect(attention).toContainText("reduced-motion review evidence is missing");
    await capture("gallery-qa-needs-attention");
    await attention.getByRole("button",{name:"Open conversation",exact:true}).click();
    const form=page.locator(".questionnaire-form");
    await expect(form).toContainText("reduced-motion review evidence is missing");
    await expect(form).toContainText("Add evidence and re-evaluate QA");
    await capture("gallery-qa-question-card");
    await openFlow(page,state);
    const detail=await selectNode(page,flowRun,"review_qa_1",0);
    // The handled failure reason is shown in the attention card, not duplicated by the current Inspector.
    await expect(page.locator('.flow-chart-seg.k-ok')).not.toHaveCount(0);
    await expect(page.locator('.flow-chart-seg.k-fail')).not.toHaveCount(0);
    await capture("gallery-parallel-green-red-native-outcomes");
    await page.getByRole("button",{name:"Open in Graph",exact:true}).first().click();
    const graph=page.locator(".graph-page");
    await expect(graph.locator('[data-region-kind="parallel"]')).toHaveCount(1);
    await page.getByRole("button",{name:"Fit all",exact:true}).click();
    await graph.locator('.react-flow__node[data-id="review_qa_1"]').click();
    await expect(page.locator(".graph-inspector")).toContainText(/failed/i);
    await capture("gallery-parallel-qa-inspector");
    observe({galleryQuestion:flowRun.flow_run_id,visual:"succeeded",qa:"failed"});
  }
  if (action.action_id === "gallery-qa-repair-answer-01") {
    const flowRun=await openFlow(page,state);
    expect(flowRun.flow_status).toBe("succeeded");
    expect(flowRun.nodes.filter(n=>n.graph_node_id==="review_qa_1").map(n=>n.status)).toEqual(["failed","succeeded"]);
    await selectNode(page,flowRun,"review_qa_1",1);
    await capture("gallery-qa-only-reevaluation");
    const coordinate=flowRun.nodes.find(n=>n.graph_node_id==="coordinate_gallery_1");
    const conversationId=coordinate?.ai_node_runtime?.conversation_id??coordinate?.ai_node_interaction?.conversation_id;
    if(!conversationId) throw new Error("Gallery coordinator has no owning Conversation");
    const coordinateDetail=await selectNode(page,flowRun,"coordinate_gallery_1",0);
    await coordinateDetail.getByRole("button",{name:"Open conversation",exact:true}).click();
    const conversation=page.locator(`.conversation-page[data-conversation-id=${JSON.stringify(conversationId)}]:visible`);
    await expect(conversation).toBeVisible();
    const guidance=conversation.locator(".conversation-turn.user,.message-row.user").filter({hasText:"After the existing Implementation child finishes integration"});
    await expect(guidance).toHaveCount(1);
    await guidance.scrollIntoViewIfNeeded();
    await capture("gallery-node-conversation-user-guidance");
    observe({galleryReevaluation:flowRun.flow_run_id,qa:flowRun.nodes.filter(n=>n.graph_node_id==="review_qa_1").map(n=>n.status)});
  }
  if (action.action_id === "gallery-release-run-fails-02") {
    const flowRun = await openFlow(page,state);
    expect(flowRun.flow_status).toBe("failed");
    expect(flowRun.nodes.filter(n=>n.graph_node_id==="release_qa_1").map(n=>n.status)).toEqual(["failed"]);
    const detail = await selectNode(page,flowRun,"release_qa_1",0);
    await expect(detail).toContainText("missing final release review evidence");
    await capture("gallery-release-failed-run-stopped");
    observe({galleryReleaseFailed:flowRun.flow_run_id,status:flowRun.flow_status});
  }
  if (action.action_id === "gallery-captain-repair-release-07") {
    await page.locator('.tree-title[data-tree-item-id="captain"]').click();
    const user = page.locator(".conversation-turn.user").filter({hasText:"Please add only the missing review evidence"});
    await user.scrollIntoViewIfNeeded();
    await capture("gallery-captain-evidence-only-repair-instruction");
    const report = page.locator(".conversation-turn.assistant").filter({hasText:"The real verifier exited 0"});
    await expect(report).toBeVisible();
    await report.scrollIntoViewIfNeeded();
    await capture("gallery-captain-repaired-evidence-real-result");
  }
  if (action.kind === "flow.continue_from" || action.action_id === "gallery-curator-run-succeeds-04") {
    const flowRun = await openFlow(page,state);
    expect(flowRun.flow_status).toBe("succeeded");
    await selectNode(page,flowRun,"release_qa_1",0);
    await capture(action.kind === "flow.continue_from" ? "gallery-continued-new-run-succeeded" : "gallery-curator-idle-run-succeeded");
    observe({galleryNewRun:flowRun.flow_run_id,status:flowRun.flow_status,action:action.action_id});
  }
  if (action.action_id === "gallery-curator-inventory-01") {
    const background = page.locator('.background-work-row[data-background-kind="spawn"]').last();
    await expect(background).toBeVisible();
    await expect(background.locator(".background-work-state")).toHaveText("Running");
    await background.scrollIntoViewIfNeeded();
    await capture("gallery-curator-background-nimbling-running");
    observe({galleryBackground:await background.innerText()});
  }
  if (action.action_id === "gallery-curator-run-denied-03") {
    const blocker = page.locator(".graph-page .run-blockers-teammate").filter({hasText:"Curator"});
    await expect(blocker).toHaveCount(1);
    await expect(blocker).toContainText("A background agent task has not finished. Wait for it or stop it in the sidebar.");
    await blocker.getByRole("button",{name:"Show in sidebar",exact:true}).click();
    const background = page.locator('.background-work-row[data-background-kind="spawn"]').last();
    await expect(background.locator(".background-work-state")).toHaveText("Running");
    await background.scrollIntoViewIfNeeded();
    await capture("gallery-run-rejected-teammate-work-remedy");
  }
  if (action.action_id === "gallery-curator-guide-01") {
    const guide = page.locator(".conversation-turn.user").filter({hasText:"Wrap up now, keep what is done"});
    await expect(guide.locator(".conversation-guide-marker")).toHaveText("Guide");
    await guide.scrollIntoViewIfNeeded();
    await capture("gallery-curator-guide-applied-to-same-turn");
    const result = page.locator(".conversation-turn.assistant").filter({hasText:"The background inventory round has finished"});
    await result.scrollIntoViewIfNeeded();
    await capture("gallery-curator-background-returned-inventory-kept");
  }
}

export async function checkGalleryBefore(page: Page, action: WebUIAction, state: ScenarioActionResult | undefined, capture: Capture) {
  if (action.action_id === "gallery-qa-repair-answer-01") {
    const form = page.locator(".questionnaire-form:visible");
    await expect(form.locator('input[type="radio"]').first()).toBeChecked();
    await expect(form.locator(".questionnaire-option-label").first()).toHaveText("Add evidence and re-evaluate QA");
    await capture("gallery-anonymous-question-first-option-selected");
  }
  if (action.kind === "flow.continue_from" && state) {
    const flowRun = await openFlow(page,state);
    expect(flowRun.flow_status).toBe("failed");
    const detail = await selectNode(page,flowRun,"release_qa_1",0);
    await expect(detail.getByRole("button",{name:"Continue from here",exact:true})).toBeEnabled();
    await capture("gallery-failed-qa-continue-from-here");
  }
  if (action.action_id === "gallery-curator-guide-01") {
    await expect(page.locator(".teammate-conversation-page[data-teammate-id=curator]")).toBeVisible();
    await expect(page.locator(".teammate-conversation-page[data-teammate-id=curator] .agent-message-composer textarea")).toHaveValue("Wrap up now, keep what is done");
    await capture("gallery-curator-guide-in-own-conversation");
  }
}
