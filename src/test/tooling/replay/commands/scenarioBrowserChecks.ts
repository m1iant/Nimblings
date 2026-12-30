import type { AsyncDeskFacts } from "./scenarioAsyncDeskChecks";
import type { BusyTeammateFacts } from "./scenarioBusyTeammateChecks";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { OperationDetailDTO } from "../../../../server";
import type { WebUIAction } from "../webuiActionSchema";
import type { ScenarioActionResult } from "../engine/runtime";
import { loadScenarioCaptainHistory, readScenarioFlow, readScenarioCaptainToolTargets, assertScenarioFlowPresentation, assertScenarioGraphInspectRow, assertScenarioIntrospectionDisplay } from "../../../support/e2e/scenarioCurrentPresentation.support";
import { checkScenarioTeammates, checkScenarioPublishedResults, checkScenarioRunGraph } from "./scenarioProductChecks";
import { assertParallelRunLive } from "./scenarioParallelChecks";
import { checkGalleryAction, checkGalleryBefore } from "./scenarioGalleryBrowserChecks";
import { assertConverterFlowRun } from "./scenarioConverterChecks";
import { aiNodeConversationSelector, directAINodeGraphSelector } from "./replayWatch";
import { attachReplayWatchLiveDiagnostics, replayWatchFailureDiagnostics } from "./replayWatchLiveDiagnostics";

/** Assertions run against the live product; screenshots complement, never replace them. */
export class ScenarioBrowserChecks {
  private errors: string[] = [];
  /** Console errors other than resource-load lines; HTTP ≥400 responses are tracked on their own. */
  private consoleErrors: string[] = [];
  private httpErrors: string[] = [];
  private expectedRejection?: { status: string; code: string };
  private responseReads: Promise<void>[] = [];
  private refusalReceipt?: { error: { code: string; details: { blockers: BusyTeammateFacts["rejections"][number]["blockers"] } } };
  readonly busyRejections: (Pick<BusyTeammateFacts["rejections"][number], "code" | "visible_message" | "blockers"> & { action_id: string })[] = [];
  /** Connection-level failures, expected while a lifecycle control restarts the AppServer; recorded only. */
  private liveDiagnostics = new Map<Page, Awaited<ReturnType<typeof attachReplayWatchLiveDiagnostics>>>();
  private failureDiagnostics?: ReturnType<typeof replayWatchFailureDiagnostics>;
  private failurePage?: Page;
  private get networkFailures() {
    const failures = [...this.liveDiagnostics.values()].flatMap(diagnostics => diagnostics.networkFailures());
    // Successful lifecycle restarts retain the original checks.json string format.
    return this.failureDiagnostics ? failures : failures.map(row => `${row.status ?? row.error_type ?? "failed"} ${row.method} ${row.url}`);
  }
  private captainMessages = 0;
  private captures = 0;
  readonly observations: unknown[] = [];
  constructor(readonly directory: string, readonly scenarioId?: string) {}

  async attach(page: Page) {
    await mkdir(this.directory, { recursive: true });
    this.liveDiagnostics.set(page, await attachReplayWatchLiveDiagnostics(page));
    page.on("pageerror", error => this.errors.push(error.message));
    page.on("console", message => {
      const text = message.text();
      if (message.type() !== "error" || text.startsWith("Failed to load resource") || text.includes("ResizeObserver loop")) return;
      this.consoleErrors.push(text);
    });
    page.on("response", response => {
      if (this.expectedRejection && response.request().method() === "POST" && /\/(?:graph-versions\/[^/]+|graph)\/runs$/.test(new URL(response.url()).pathname)) {
        this.responseReads.push((async () => { this.refusalReceipt = await response.json(); })());
      }
      const line = `${response.status()} ${response.request().method()} ${response.url()}`;
      // 502 is the dev server's forwarder saying it could not reach the AppServer: a connection
      // failure like the ones below (expected while a lifecycle control restarts it), not an answer.
      if (response.status() !== 502 && response.status() >= 400) {
        const expected = this.expectedRejection;
        const read = (async () => {
          if (expected && response.request().method() === "POST" && /\/(?:graph-versions\/[^/]+|graph)\/runs$/.test(new URL(response.url()).pathname)) {
            try { const body = await response.json(); if (body.status === expected.status && (body.code ?? body.error?.code) === expected.code) return; } catch { /* remains a real HTTP failure */ }
          }
          this.httpErrors.push(line);
        })();
        this.responseReads.push(read);
      }
    });
  }

  /** Save the first failure boundary before cleanup; never replace the original error. */
  recordFailure(error: unknown, page?: Page, action?: WebUIAction, state?: ScenarioActionResult): string {
    const original = String(error);
    if (!this.failureDiagnostics) {
      this.failurePage = page;
      try { this.failureDiagnostics = replayWatchFailureDiagnostics(page, action, state); }
      catch (diagnosticError) { this.failureDiagnostics = { diagnostic_errors: [String(diagnosticError)] }; }
    }
    return original;
  }

  private failureEvidence() {
    if (!this.failureDiagnostics) return {};
    let snapshot = this.failureDiagnostics;
    try {
      const latest = this.failurePage && this.liveDiagnostics.get(this.failurePage)?.snapshot();
      // Reads stay frozen at failure; append the connection timeline through owned cleanup.
      if (latest) snapshot = { ...snapshot, connection_events: latest.connection_events, replay_close_started_at: latest.replay_close_started_at };
    } catch { /* retain the original failure snapshot */ }
    return { browserFailureDiagnostics: snapshot };
  }

  async before(action: WebUIAction, page?: Page, state?: ScenarioActionResult) {
    this.expectedRejection = action.wait_for.kind === "command.result" && action.wait_for.code ? { status: action.wait_for.status, code: action.wait_for.code } : undefined;
    if (page && this.scenarioId === "example-2-art-gallery") await checkGalleryBefore(page,action,state,name=>this.capture(page,name));
    // HTTP host kill: the reopened page (Needs attention, reopen report) before the user sends it to Captain.
    if (page && this.scenarioId === "example-1-http-server" && action.kind === "reopen_report.send_to_captain") {
      await (await this.frameHttp(page, action.action_id))();
      await this.captureHttp(page, `${action.action_id}-before`);
      // The reopen report page, with its items, note box and Send to Captain, before it is sent.
      await page.locator(".reopen-report-link:visible, .reopen-report-compact:visible").first().click();
      await expect(page.locator(".reopen-report-page").first()).toBeVisible();
      await this.captureHttp(page, "reopen-report-page");
      await page.locator('.tree-title[data-tree-item-id="captain"]').click();
    }
    // The controller has opened the actual node conversation and staged the user's answer.
    if (page && this.scenarioId === "example-3-parallel-audit" && action.kind === "input.answer") {
      const target = directAINodeGraphSelector(action);
      if (!target) throw new Error("Audit answer has no Graph node conversation.");
      const question = page.locator(`${aiNodeConversationSelector(target.graph_node_id)} .questionnaire-form`);
      await expect(question).toBeVisible();
      await expect(question).toContainText(/France/);
      await expect(question).toContainText(/Germany/);
      await question.scrollIntoViewIfNeeded();
      await expect(question).toBeInViewport({ ratio: 1 });
      await this.capture(page, "audit-question");
    }
    // A user-sent reopen report enters Captain as the user's own input, shown as one user turn.
    if (page && action.kind === "reopen_report.send_to_captain") this.captainMessages++;
    if (!page || action.kind !== "captain.prompt.submit") return;
    this.captainMessages++;
    // Sample rendered frames across optimistic admission and normalized adoption.
    // No synthetic refresh, read replacement, or injected runtime event is used.
    await page.evaluate(text => {
      const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
      const expected = normalize(text);
      const probe = { seen: false, done: false, frames: [] as { count: number; queue: number }[] };
      const sample = () => {
        const count = Array.from(document.querySelectorAll<HTMLElement>(".conversation-turn.user,.message-row.user"))
          .filter(node => normalize(node.textContent ?? "").includes(expected)).length;
        const queue = Array.from(document.querySelectorAll<HTMLElement>(".managed-queue-item"))
          .filter(node => normalize(node.textContent ?? "").includes(expected)).length;
        if (count) probe.seen = true;
        if (probe.seen) probe.frames.push({ count, queue });
        if (!probe.done) requestAnimationFrame(sample);
      };
      Object.assign(window, { scenarioInputProbe: probe });
      requestAnimationFrame(sample);
    }, String(action.payload.text));
  }

  async after(action: WebUIAction, page?: Page, state?: ScenarioActionResult) {
    await Promise.all(this.responseReads.splice(0));
    this.expectedRejection = undefined;
    if (!page) return;
    if (this.scenarioId === "example-2-art-gallery" && state) await checkGalleryAction(page, action, state, name => this.capture(page, name), value => this.observations.push(value));
    if (action.wait_for.kind === "command.result" && action.wait_for.code === "flow_teammates_busy") {
      // The Graph also retains the previous Run's failure. Read this command's
      // live refusal, whose heading differs from that historical notice.
      const refusal = page.getByTestId("flow-run-blockers").filter({ hasText: "This FlowRun did not start." });
      await expect(refusal).toBeVisible();
      if (!this.refusalReceipt) throw new Error("Busy Run has no actual command receipt.");
      this.busyRejections.push({ action_id: action.action_id, code: this.refusalReceipt.error.code, blockers: this.refusalReceipt.error.details.blockers, visible_message: await refusal.innerText() });
      this.refusalReceipt = undefined;
      await this.measure(page, action.action_id);
      await this.capture(page, action.action_id);
      return;
    }
    if (this.scenarioId === "example-3-parallel-audit" && action.kind === "input.answer") {
      // afterAction returned to the Run's canvas. Reopen the same real node as a keyboard user,
      // rather than accidentally labelling another canvas screenshot as the answered question.
      const target = directAINodeGraphSelector(action);
      if (!target) throw new Error("Audit answer has no Graph node conversation.");
      const node = page.locator(`.react-flow__node[data-id=${JSON.stringify(target.graph_node_id)}]`);
      await node.focus();
      await node.press("Enter");
      const exchange = page.locator(`${aiNodeConversationSelector(target.graph_node_id)} .conversation-input-exchange[data-input-status="answered"]`).last();
      await expect(exchange).toBeVisible();
      await expect(exchange.locator(".answered-questionnaire")).toBeVisible();
      await expect(exchange.locator(".conversation-input-answer")).toContainText(/France/);
      await expect(exchange.locator(".conversation-input-answer")).toContainText(/Germany/);
      // Chromium's nearest scroll can leave a fractional edge clipped by the
      // transcript viewport. Center the real exchange without relaxing visibility.
      await exchange.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
      await expect(exchange).toBeInViewport({ ratio: 1 });
      await this.capture(page, "audit-answered");
    }
    // example-5: right after the Run starts and the question is open, the other two branches must be inside
    // their Shell commands at the same time. Assert it on the live Run, then the capture below shows it.
    if (this.scenarioId === "example-3-parallel-audit" && action.kind === "graph.run.start") {
      const flowRunId = state?.graphs.find(graph => graph.flow_run_id)?.flow_run_id;
      if (!state?.session_id || !flowRunId) throw new Error("example-5 Run has no FlowRun to observe.");
      await assertParallelRunLive(page, new URL(page.url()).origin, state.session_id, flowRunId, value => this.observations.push(value));
    }
    expect(this.errors, "Uncaught browser errors").toEqual([]);
    if (action.kind === "captain.prompt.submit") {
      const row = page.locator(".conversation-turn.user").filter({ hasText: String(action.payload.text) });
      await expect(row).toHaveCount(1);
      const probe = await page.evaluate(() => {
        const probe = (window as unknown as { scenarioInputProbe: { done: boolean; frames: { count: number; queue: number }[] } }).scenarioInputProbe;
        probe.done = true;
        return probe.frames;
      });
      expect(probe.length, "Observed actual rendered input admission").toBeGreaterThan(0);
      expect(probe.filter(frame => frame.count !== 1 || frame.queue !== 0), "Idle input stays in exactly one conversation row without a queue flash").toEqual([]);
      this.observations.push({ action: action.action_id, inputFrames: probe.length });
    }
    await this.measure(page, action.action_id);
    if (this.scenarioId === "example-3-parallel-audit" && ["stockkeeper-start-recount", "wait-busy-notice", "stockkeeper-free-message"].includes(action.action_id)) {
      await this.frameAuditAction(page, action.action_id);
      await this.measure(page, `${action.action_id}-framed`);
      await this.capture(page, action.action_id);
    }
    if (this.scenarioId === "example-4-async-desk") {
      if (action.kind === "conversation.interrupt") await expect(page.locator(".teammate-conversation-page")).toContainText(/Interrupted/i);
      await this.frameAsyncDeskAction(page, action.action_id);
      await this.capture(page, action.action_id);
    }
    // HTTP async chapters: the page each action leaves (Background rows, refusals, Teammate turns,
    // external event, notices, reopen report handling) is the evidence the final plan asks to see.
    if (this.scenarioId === "example-1-http-server" && action.action_id.startsWith("http-p2-") && action.kind !== "graph.run.start") {
      const restore = await this.frameHttp(page, action.action_id);
      try { await this.captureHttp(page, action.action_id, action.kind === "process.signal"); }
      finally { await restore(); }
      await this.captureHttpExtras(page, action.action_id);
      return;
    }
    if (action.kind === "captain.prompt.submit" && this.captainMessages === 1 || action.kind === "graph.run.start" || action.kind.startsWith("recovery.")) {
      await this.capture(page, action.action_id);
    }
  }

  async final(page: Page, state: ScenarioActionResult, asyncDeskFacts?: AsyncDeskFacts) {
    if (this.scenarioId === "example-4-async-desk" && !asyncDeskFacts) throw new Error("Async desk browser acceptance requires independent native facts.");
    const sessionId = state.session_id!;
    // The external-event marker belongs to the signal's own screenshot, not to the final pages.
    if (this.scenarioId === "example-1-http-server") await page.locator("[data-replay-external-event]").evaluateAll(elements => elements.forEach(element => { (element as HTMLElement).style.visibility = "hidden"; }));
    const origin = new URL(page.url()).origin;
    for (const graph of state.graphs) {
      if (!graph.flow_run_id) continue;
      await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`flow-run:${graph.flow_run_id}`)}]`).click();
      const flowRun = await readScenarioFlow(page, origin, sessionId, graph.flow_run_id);
      await assertScenarioFlowPresentation(page, flowRun);
      if (this.scenarioId === "json-yaml-converter") assertConverterFlowRun(flowRun);
      await this.measure(page, "final-flow");
      await this.capture(page, "final-flow");
    }
    await page.locator('.tree-title[data-tree-item-id="captain"]').click();
    await loadScenarioCaptainHistory(page, this.captainMessages);
    if (this.scenarioId === "example-3-parallel-audit") await this.captureAuditCaptainReport(page);
    if (this.scenarioId === "example-4-async-desk" && asyncDeskFacts) {
      await this.captureAsyncDeskSummary(page, asyncDeskFacts);
      await page.locator('.tree-title[data-tree-item-id="captain"]').click();
    }
    // One representative detail per rendered tool title (in Notebook, per family and action:
    // "Graph/Create" and "Graph/Inspect" are different tools). Avoid hundreds of
    // duplicate screenshots for identical tools and repeated lifecycle dots.
    // Most rows open their detail with "Open detail"; a Classic Graph Inspect row is compact and
    // navigates through its graph-name button, so it is collected by its title too.
    const rows = page.locator(".transcript-tool-row");
    const rowTargets = await readScenarioCaptainToolTargets(page, origin, sessionId);
    const titles = new Set<string>();
    const seenTitles = new Set<string>();
    const representatives: Array<{ id: string; title: string; entry: "open-detail" | "graph-name" }> = [];
    for (let i = 0; i < await rows.count(); i++) {
      const row = rows.nth(i);
      const kind = ((await row.locator(".tool-kind").first().textContent().catch(() => "")) ?? "").trim();
      const verb = await row.locator(".tool-verb").count()
        ? ((await row.locator(".tool-verb").first().textContent()) ?? "").trim() : "";
      const title = verb ? `${kind}/${verb}` : kind;
      const id = await row.getAttribute("data-tool-invocation-id");
      if (!id || !title) continue;
      seenTitles.add(title);
      if (titles.has(title)) continue;
      const entry = title === "Graph Inspect"
        ? (await row.locator(".tool-primary button").count() ? "graph-name" as const : undefined)
        : (await row.getByRole("button", { name: "Open detail", exact: true }).count() ? "open-detail" as const : undefined);
      if (!entry) continue;
      titles.add(title);
      representatives.push({ id, title, entry });
    }
    for (const [ordinal, { id, title, entry }] of representatives.entries()) {
      const row = page.locator(`.transcript-tool-row[data-tool-invocation-id=${JSON.stringify(id)}]`);
      const response = await page.request.get(`${origin}/sessions/${encodeURIComponent(sessionId)}/operations/${encodeURIComponent(id)}`);
      expect(response.ok()).toBe(true);
      const detail = await response.json() as OperationDetailDTO;
      expect(detail.operation.operation_id).toBe(id);
      if (entry === "graph-name") {
        await assertScenarioGraphInspectRow(row, detail, rowTargets.get(id));
        await row.locator(".tool-primary button").click();
      } else await row.getByRole("button", { name: "Open detail", exact: true }).click();
      if (detail.operation.tool_id === "tool:agent.spawn") {
        // An Agent row's detail is the spawned Agent's own conversation, opened with its task from Captain.
        const agentPage = page.locator(".conversation-page").filter({ hasText: "Task from" });
        await expect(agentPage).toBeVisible();
        await this.measure(page, `tool-${id}`);
        if (this.captures < 12) await this.capture(page, `detail-${titles.size}-${ordinal}`);
        await page.locator('.tree-title[data-tree-item-id="captain"]').click();
        continue;
      }
      const detailPanel = page.locator(".operation-detail-page, .operation-page");
      await expect(detailPanel).toBeVisible();
      await expect(page.getByText("Refreshing details…", { exact: true })).toHaveCount(0);
      if (detail.view.kind === "tool" && detail.view.introspection) {
        // The Graph Inspect transcript row is compact; its Operation detail renders the behavioral
        // view, or the recorded error text when the read failed. Classic opens it from the graph
        // name, Notebook from Open detail; the detail is the same.
        const graphInspect = entry === "graph-name" || title === "Graph/Inspect";
        if (graphInspect) {
          if (detail.view.introspection.result) await expect(detailPanel.locator(".introspection-view")).toBeVisible();
          const errorMessage = detail.view.error?.message;
          if (detail.operation.outcome && detail.operation.outcome !== "success" && errorMessage) await expect(detailPanel).toContainText(errorMessage.slice(0, 80));
          await expect(detailPanel).toContainText(detail.operation.outcome ?? detail.operation.operation_status);
        } else await assertScenarioIntrospectionDisplay(detailPanel, detail);
      }
      await this.measure(page, `tool-${id}`);
      if (this.captures < 12) await this.capture(page, `detail-${titles.size}-${ordinal}`);
      await page.locator('.tree-title[data-tree-item-id="captain"]').click();
    }
    // A Graph Inspect row has no "Open detail" button; its current entry must still have been exercised.
    if (seenTitles.has("Graph Inspect")) expect(titles.has("Graph Inspect"), "Graph Inspect rows must open their detail through the graph-name button").toBe(true);
    if (seenTitles.has("Graph/Inspect")) expect(titles.has("Graph/Inspect"), "Notebook Graph/Inspect rows must open their detail through Open detail").toBe(true);
    // The Captain tab is the pinned "Captain agent" tab; internal context markers never reach the page.
    await page.locator('.tree-title[data-tree-item-id="captain"]').click();
    const captainTab = page.locator(".tab.tab-kind-captain");
    await expect(captainTab).toHaveCount(1);
    await expect(captainTab).toContainText("Captain agent");
    await expect(captainTab.locator(".tab-close")).toHaveCount(0);
    expect(await page.locator("body").innerText(), "internal context markers stay out of the page").not.toContain("contextCheckpoint");

    // Every Run's Graph, in Run order, then Teammates and the Scenario's own published results.
    const observe = (value: unknown) => this.observations.push(value);
    const flowRunIds = await page.locator('.tree-title[data-tree-item-id^="flow-run:"]').evaluateAll(elements => elements
      .map(element => ({ id: element.getAttribute("data-tree-item-id")!.slice("flow-run:".length), n: Number(/(\d+)\s*$/.exec(element.textContent?.trim() ?? "")?.[1] ?? 0) }))
      .sort((a, b) => a.n - b.n).map(item => item.id));
    expect(flowRunIds.length, "every started Run is in the tree").toBeGreaterThanOrEqual(state.graphs.filter(graph => graph.flow_run_id).length);
    for (const flowRunId of flowRunIds) {
      await checkScenarioRunGraph(page, origin, sessionId, flowRunId, observe, name => this.capture(page, name));
      await this.measure(page, `graph-${flowRunId}`);
    }
    // The generic checks opened an AINode's tool detail. Re-enter the actual
    // final canvas before taking a screenshot named final-graph.
    await this.captureFinalGraph(page, origin, sessionId, flowRunIds.at(-1)!);
    await this.measure(page, "final-graph");
    if (this.scenarioId === "example-4-async-desk") await this.captureAsyncDeskProcesses(page);
    await checkScenarioTeammates(page, origin, sessionId, observe);
    if (this.scenarioId) await checkScenarioPublishedResults(page, origin, sessionId, this.scenarioId, flowRunIds, observe, asyncDeskFacts);
    // The URL keeps only the Session; everything else is browser-local.
    expect([...new URL(page.url()).searchParams.keys()]).toEqual(["session"]);

    expect(this.errors).toEqual([]);
    expect(this.consoleErrors, "browser console errors").toEqual([]);
    await Promise.all(this.responseReads.splice(0));
    expect(this.httpErrors, "HTTP error responses").toEqual([]);
    this.observations.push({
      finalCaptainMessages: this.captainMessages, representativeDetails: representatives.length,
      representativeTitles: [...titles], titlesWithoutDetailEntry: [...seenTitles].filter((title) => !titles.has(title)), errors: this.errors,
      networkFailures: this.networkFailures,
    });
  }

  /** Screenshot scrolling is temporary; a pixel offset cannot restore tail-follow after a new reply. */
  private async rememberHttpPosition(page: Page) {
    const conversation = page.locator(".conversation-page:visible").first();
    const saved = await conversation.count() ? await conversation.evaluate(element => {
      const list = element.querySelector<HTMLElement>(".conversation-history-viewport");
      if (!list) return undefined;
      const latest = element.querySelector<HTMLElement>(".conversation-return-latest");
      const top = list.getBoundingClientRect().top;
      const visible = Array.from(list.querySelectorAll<HTMLElement>("[data-item-id], [data-tool-invocation-id]"))
        .find(row => row.getBoundingClientRect().bottom > top + 1);
      const attribute = visible?.hasAttribute("data-item-id") ? "data-item-id" : "data-tool-invocation-id";
      return { id: element.getAttribute("data-conversation-id"), top: list.scrollTop,
        following: !latest || latest.offsetParent === null,
        anchor: visible ? { attribute, id: visible.getAttribute(attribute), offset: visible.getBoundingClientRect().top - top } : undefined,
        outerTop: element.closest(".content-surface")?.scrollTop };
    }) : undefined;
    return async () => {
      if (!saved) return;
      if (saved.id !== null) await expect(conversation).toHaveAttribute("data-conversation-id", saved.id);
      const list = conversation.locator(".conversation-history-viewport");
      if (saved.following) {
        const latest = conversation.getByRole("button", { name: "Back to latest", exact: true });
        if (await latest.isVisible()) await latest.click();
        await expect(latest).toHaveCount(0);
        // A questionnaire may align the first line within the product's 48px tail zone.
        await expect.poll(() => list.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(48);
      } else {
        const restoredTop = await list.evaluate((element, saved) => {
          const anchor = saved.anchor;
          const row = anchor && Array.from(element.querySelectorAll<HTMLElement>("[data-item-id], [data-tool-invocation-id]"))
            .find(row => row.getAttribute(anchor.attribute) === anchor.id);
          element.scrollTop = row && anchor
            ? element.scrollTop + row.getBoundingClientRect().top - element.getBoundingClientRect().top - anchor.offset
            : saved.top;
          return element.scrollTop;
        }, saved);
        if (saved.outerTop !== undefined) await conversation.evaluate((element, top) => {
          const surface = element.closest(".content-surface");
          if (surface) surface.scrollTop = top;
        }, saved.outerTop);
        await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeCloseTo(restoredTop, 0);
        await expect(conversation.getByRole("button", { name: "Back to latest", exact: true })).toBeVisible();
      }
    };
  }

  /** HTTP async chapters: latest transcript, Background rows in the sidebar, and the exact item for this moment. */
  async frameHttp(page: Page, actionId: string) {
    // Record, never correct: whether the product's transcript follows the latest turn is itself evidence.
    const follow = await page.evaluate(() => {
      const viewport = document.querySelector<HTMLElement>(".conversation-page:not([hidden]) .conversation-history-viewport");
      const latest = Array.from(document.querySelectorAll<HTMLElement>("button")).find(button => button.textContent?.trim() === "Back to latest" && button.offsetParent !== null);
      return viewport ? { backToLatest: !!latest, scrollTop: Math.round(viewport.scrollTop), scrollHeight: viewport.scrollHeight, clientHeight: viewport.clientHeight } : { backToLatest: !!latest };
    });
    this.observations.push({ httpFollow: actionId, ...follow });
    const restore = await this.rememberHttpPosition(page);
    try {
      const background = page.locator(".background-work-row");
      if (await background.count()) await background.last().scrollIntoViewIfNeeded();
      const focus = actionId === "http-p2-wait-client-2-loss"
        ? page.locator(".conversation-turn").filter({ hasText: "your tool call http-p2-spawn-client-2" }).last()
        : actionId === "http-p2-dataset-wait"
          ? page.locator(".conversation-turn.user").filter({ hasText: "Approve the schema your Nimbling is waiting for" }).last()
          : actionId === "http-p2-report-send-to-captain"
            ? page.locator(".restart-report-attachment").last()
            : actionId === "http-p2-wait-client-4-return"
              ? page.locator(".conversation-turn").filter({ hasText: "your tool call http-p2-spawn-client-4" }).last()
              : actionId === "http-p2-wait-server-4-end"
                ? page.locator(".conversation-turn.assistant").filter({ hasText: "The checkpoint client finished" }).last()
                : undefined;
      // Only frame when this moment's item is on the current page; the screenshot itself is the evidence.
      if (focus && await focus.count()) {
        // The sent report card is a closed <details>; open it so its handled items are in the picture.
        if (actionId === "http-p2-report-send-to-captain" && !await focus.evaluate(element => (element as HTMLDetailsElement).open)) await focus.locator("summary").click();
        await focus.evaluate(element => element.scrollIntoView({ block: "start", behavior: "instant" }));
      }
      return restore;
    } catch (error) { await restore(); throw error; }
  }

  /** The replay's external-event marker stays only on the signal's own screenshot. */
  async captureHttp(page: Page, name: string, showExternalEvent = false) {
    const banner = page.locator("[data-replay-external-event]");
    if (!showExternalEvent && await banner.count()) await banner.evaluate(element => { (element as HTMLElement).style.visibility = "hidden"; });
    try { await this.capture(page, name); }
    finally { if (await banner.count()) await banner.evaluate(element => { (element as HTMLElement).style.visibility = ""; }); }
  }

  /** Pages that only open on demand: the killed server's process page and the client Nimbling's own conversation. */
  async captureHttpExtras(page: Page, actionId: string) {
    if (!["http-p2-signal-server-2", "http-p2-report-send-to-captain", "http-p2-wait-client-2-loss", "http-p2-wait-client-4-return"].includes(actionId)) return;
    const captainItem = page.locator('.tree-title[data-tree-item-id="captain"]');
    await captainItem.click();
    const restore = await this.rememberHttpPosition(page);
    try {
      const openClient = async (task: string, reply: string, name: string) => {
        const row = page.locator(".transcript-tool-row").filter({ hasText: task }).last();
        // Returning to latest intentionally discards old pages. Read the target
        // explicitly instead of relying on earlier screenshots having loaded it.
        if (!await row.count()) await loadScenarioCaptainHistory(page, this.captainMessages, row);
        await row.scrollIntoViewIfNeeded();
        await row.getByRole("button", { name: "Open detail", exact: true }).click();
        const conversation = page.locator(".conversation-page").filter({ hasText: "Task from" });
        await expect(conversation).toBeVisible();
        const answer = conversation.locator(".conversation-turn.assistant").filter({ hasText: reply }).last();
        await expect(answer).toBeVisible();
        await answer.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
        await this.captureHttp(page, name);
        // The same Nimbling keeps one Conversation across re-dispatches: record its identity and show its earlier tasks.
        this.observations.push({ httpClientConversation: name, tasks: await conversation.getByText("Task from", { exact: false }).count(),
          conversation: await conversation.evaluate(element => element.getAttribute("data-conversation-id") ?? element.querySelector("[data-conversation-id]")?.getAttribute("data-conversation-id") ?? null) });
        const history = conversation.locator(".conversation-history-viewport").first();
        if (await history.count()) { await history.evaluate(element => { element.scrollTop = 0; }); await page.waitForTimeout(300); }
        await this.captureHttp(page, `${name}-earlier`);
      };
      if (actionId === "http-p2-signal-server-2") {
        const ended = page.locator('.tree-title[data-tree-item-id="processes:ended"]');
        if (await ended.count() && await ended.getAttribute("aria-expanded") === "false") await ended.click();
        await page.locator('.tree-title[data-tree-kind="process"][title="python3 HTTP_ASYNC_AUDIT.py down 1 && exec python3 -u service.py"]').first().click();
        await expect(page.locator(".async-shell-detail")).toBeVisible();
        await expect(page.getByTestId("process-state")).toBeVisible();
        await this.captureHttp(page, "server-2-signal-process", true);
        await page.locator('.tree-title[data-tree-item-id="captain"]').click();
      } else if (actionId === "http-p2-report-send-to-captain") {
        // After Captain's restart.resolve: the same report page with its handled items.
        await page.locator(".reopen-report-link:visible, .reopen-report-compact:visible").first().click();
        await expect(page.locator(".reopen-report-page").first()).toBeVisible();
        await this.captureHttp(page, "reopen-report-handled");
        await page.locator('.tree-title[data-tree-item-id="captain"]').click();
        // Captain's turn on the sent report: its item-by-item decisions, then server-4 and the same client's new task.
        for (const [text, name] of [["I have the report you attached", "captain-report-handling"], ["Server-4 returned HTTP 200", "captain-server-4-redispatch"]] as const) {
          const reply = page.locator(".conversation-turn.assistant").filter({ hasText: text }).last();
          if (!await reply.count()) await loadScenarioCaptainHistory(page, this.captainMessages, reply);
          await expect(reply).toBeVisible();
          await reply.evaluate(element => element.scrollIntoView({ block: "start", behavior: "instant" }));
          await this.captureHttp(page, name);
        }
      } else if (actionId === "http-p2-wait-client-2-loss") {
        await openClient("from your saved checkpoint 4", "ECONNREFUSED", "client-loss-same-conversation");
      } else if (actionId === "http-p2-wait-client-4-return") {
        await openClient("from your saved checkpoint 10", "six attempts", "client-continued-same-conversation");
      }
    } finally { await captainItem.click(); await restore(); }
  }

  /** Show the stockkeeper's actual latest exchange, including the native notice before the next user Turn. */
  async frameAuditAction(page: Page, actionId: string) {
    if (!["stockkeeper-start-recount", "wait-busy-notice", "stockkeeper-free-message"].includes(actionId)) return;
    const conversation = page.locator('.teammate-conversation-page[data-teammate-id="stockkeeper"]:visible');
    if (!await conversation.count()) await page.locator('.tree-title[data-tree-item-id="teammate:stockkeeper"]').click();
    await expect(conversation).toBeVisible();
    const latest = page.getByRole("button", { name: "Back to latest", exact: true });
    if (await latest.isVisible()) await latest.click();
    const frameFollowingReply = async (predecessor: string) => {
      // A completed native Turn can reach the browser after its notice/user item.
      // Wait for its actual reply instead of reusing an earlier assistant message.
      await expect.poll(() => conversation.evaluate((root, selector) => {
        const before = Array.from(root.querySelectorAll(selector)).at(-1);
        const reply = Array.from(root.querySelectorAll(".conversation-turn.assistant")).at(-1);
        return !!(before && reply && (before.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING));
      }, predecessor)).toBe(true);
      const reply = conversation.locator(".conversation-turn.assistant").last();
      await reply.scrollIntoViewIfNeeded();
      await expect(reply).toBeInViewport({ ratio: 1 });
    };
    if (actionId === "stockkeeper-start-recount") {
      const command = conversation.locator(".transcript-tool-row").filter({ hasText: "sh scripts/recount.sh" }).last();
      await command.scrollIntoViewIfNeeded();
      await expect(command).toBeInViewport({ ratio: 1 });
      await expect(command).toContainText(/Background/i);
      await expect(command).toHaveAttribute("data-tool-outcome", "success");
      const sidebar = page.locator('.background-work-row[data-background-kind="shell"]').filter({ has: page.locator('.background-work-title[title="sh scripts/recount.sh"]') });
      await expect(sidebar).toBeInViewport({ ratio: 1 });
      await expect(sidebar).toContainText(/running/i);
    } else if (actionId === "wait-busy-notice") {
      const notice = '.conversation-turn[data-item-kind="system"], .conversation-shell-exit-notice';
      await frameFollowingReply(notice);
      await expect(conversation.locator(notice).last()).toBeInViewport({ ratio: 1 });
    } else {
      const user = conversation.locator(".conversation-turn.user").filter({ hasText: "Do not start it again" }).last();
      await expect(user).toBeVisible();
      await frameFollowingReply(".conversation-turn.user");
      await expect(user).toBeInViewport({ ratio: 1 });
    }
  }

  /** Scroll the real transcript; visible DOM alone does not mean it is in the PNG. */
  async frameAsyncDeskAction(page: Page, actionId: string) {
    const conversation = page.locator(".teammate-conversation-page:visible");
    if (!await conversation.count()) return;
    const latest = page.getByRole("button", { name: "Back to latest", exact: true });
    if (await latest.isVisible()) await latest.click();
    if (["editor-slow-check", "wait-busy-background", "editor-interrupt"].includes(actionId)) {
      const background = conversation.locator(".transcript-tool-row").filter({ hasText: "sh scripts/wordcount.sh" }).last();
      const foreground = conversation.locator(".transcript-tool-row").filter({ hasText: "sleep 20; test -s summary.md" }).last();
      await foreground.scrollIntoViewIfNeeded();
      await expect(background).toBeInViewport({ ratio: 1 });
      await expect(foreground).toBeInViewport({ ratio: 1 });
      await expect(foreground).toContainText(actionId === "editor-interrupt" ? /interrupted/i : /running/i);
      if (actionId === "editor-interrupt") {
        const interrupted = conversation.getByText("Turn interrupted", { exact: true });
        await expect(interrupted).toBeInViewport({ ratio: 1 });
      }
    } else if (["editor-finish", "wait-busy-background-ended", "wait-busy-notice"].includes(actionId)) {
      const stopped = conversation.getByText("Stopped the background word count; test -s summary.md passed.", { exact: true });
      await stopped.scrollIntoViewIfNeeded();
      await expect(stopped).toBeInViewport({ ratio: 1 });
      await expect(conversation.locator(".transcript-tool-row").filter({ hasText: /Shell\s+Stop/ }).last()).toBeInViewport({ ratio: 1 });
    }
  }

  async captureFinalGraph(page: Page, origin: string, sessionId: string, flowRunId: string) {
    await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`flow-run:${flowRunId}`)}]`).click();
    const flowRun = await readScenarioFlow(page, origin, sessionId, flowRunId);
    await page.locator(".flow-run-page, .content-surface").getByRole("button", { name: "Open in Graph" }).first().click();
    const graph = page.locator(`.graph-page[data-graph-id=${JSON.stringify(flowRun.graph_id)}]`);
    await expect(graph).toBeVisible();
    await expect(graph.locator(".react-flow__node")).toHaveCount(flowRun.graph.nodes.length);
    await page.getByRole("button", { name: "Fit all", exact: true }).click();
    await page.waitForTimeout(400);
    await expect(page.locator(".operation-detail-page:visible, .operation-page:visible")).toHaveCount(0);
    await this.capture(page, "final-graph");
    if (this.scenarioId === "example-3-parallel-audit") {
      const inventory = flowRun.graph.nodes.find(node => node.graph_node_id === "inventory_1");
      expect(inventory?.scope_refs, "Inventory remains bound to stockkeeper").toContainEqual(expect.objectContaining({ kind: "teammate", teammate_id: "stockkeeper" }));
      const finder = graph.getByRole("textbox", { name: "Find a node", exact: true });
      await finder.fill(inventory!.label);
      await graph.getByRole("button", { name: `Locate ${inventory!.label} at readable zoom`, exact: true }).click();
      const avatar = graph.locator('.react-flow__node[data-id="inventory_1"] .graph-identity-avatar');
      await expect(avatar).toHaveAttribute("title", /stockkeeper/i);
      await expect(avatar).toBeInViewport({ ratio: 1 });
      await expect.poll(async () => (await avatar.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(18);
      await expect.poll(() => avatar.evaluate(el => ((el.tagName === "IMG" ? el : el.querySelector("img")) as HTMLImageElement | null)?.naturalWidth ?? 0)).toBeGreaterThan(0);
      await this.capture(page, "inventory-teammate");
    }
  }

  /** Open the recorded File read through its existing product entry, never a reconstructed document. */
  async captureAsyncDeskSummary(page: Page, facts: Pick<AsyncDeskFacts, "summary" | "book_seeds">) {
    const normalize = (text: string) => text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
    const quotation = [...facts.summary.matchAll(/[“"]([^”"]+)[”"]/g)].map(match => match[1]!).find(quote =>
      quote.split(/\s+/).length >= 8 && facts.book_seeds.some(book => normalize(book.text).includes(normalize(quote))));
    if (!quotation) throw new Error("Summary has no source-grounded quotation to frame.");
    const read = page.locator(".transcript-tool-row").filter({ hasText: "summary.md" }).last();
    await read.getByRole("button", { name: "Open detail", exact: true }).click();
    const detail = page.locator(".operation-detail-page, .operation-page");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("summary.md");
    const wrap = detail.getByRole("button", { name: "Wrap code lines", exact: true });
    if (await wrap.isVisible()) await wrap.click();
    const line = detail.locator(".source-code-viewer code > span").filter({ hasText: quotation }).first();
    await line.scrollIntoViewIfNeeded();
    await expect(line).toBeInViewport({ ratio: 1 });
    await this.capture(page, "summary-source-quotation");
  }

  /** Current product exposes Processes in the sidebar and opens a process detail page. */
  async captureAsyncDeskProcesses(page: Page) {
    const ended = page.locator('.tree-title[data-tree-item-id="processes:ended"]');
    if (await ended.count() && await ended.getAttribute("aria-expanded") === "false") await ended.click();
    const process = page.locator('.tree-title[data-tree-item-id^="process:"]').first();
    await expect(process, "Async desk has a native background process in Processes").toBeVisible();
    await process.click();
    await expect(page.locator(".async-shell-detail")).toBeVisible();
    await expect(page.getByTestId("process-state")).toBeVisible();
    await this.measure(page, "async-desk-processes");
    await this.capture(page, "async-desk-processes");
  }

  async captureBusyProcess(page: Page, invocation: string, name: string) {
    const ended = page.locator('.tree-title[data-tree-item-id="processes:ended"]');
    if (await ended.count() && await ended.getAttribute("aria-expanded") === "false") await ended.click();
    await page.locator(`.tree-title[data-tree-item-id=${JSON.stringify(`process:${invocation}`)}]`).click();
    await expect(page.locator(".async-shell-detail")).toBeVisible();
    await expect(page.getByTestId("process-state")).toBeVisible();
    await this.capture(page, name);
  }

  /** Called with the actual completed Run's Captain history open, before browsing tool details. */
  async captureAuditCaptainReport(page: Page) {
    const report = page.locator('.conversation-page .conversation-turn.assistant[aria-label="Assistant message"]').last();
    await expect(report).toContainText("report/index.html");
    await expect(report).toContainText(/France/);
    await expect(report).toContainText(/Germany/);
    const table = report.locator("table").first();
    if (!await table.count()) {
      await report.scrollIntoViewIfNeeded();
      await expect(report).toBeInViewport({ ratio: 1 });
      await this.capture(page, "audit-captain-report");
      return;
    }
    // A real captured report can exceed one screen, especially in Notebook.
    // Scroll the product's transcript and table independently; keep readable text.
    const introduction = report.locator("p").first();
    await introduction.evaluate(element => {
      element.scrollIntoView({ block: "start", behavior: "instant" });
      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY)) {
          parent.scrollBy({ top: -16, behavior: "instant" });
          return;
        }
      }
      window.scrollBy(0, -16);
    });
    await expect(introduction).toBeInViewport({ ratio: 1 });
    await expect(table.locator("thead")).toBeInViewport({ ratio: 1 });
    await this.capture(page, "audit-captain-report");
    const lastFinding = table.locator("tbody tr").last();
    await lastFinding.scrollIntoViewIfNeeded();
    await expect(lastFinding).toBeInViewport({ ratio: 1 });
    await this.capture(page, "audit-captain-report-findings");
    const path = report.locator("p").filter({ hasText: "report/index.html" }).last();
    await path.evaluate(element => element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }));
    await expect(path).toBeInViewport({ ratio: 1 });
    await this.capture(page, "audit-captain-report-path");
  }

  async measure(page: Page, name: string) {
    const metrics = await page.evaluate(() => ({
      viewport: { width: innerWidth, height: innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      activeTab: document.querySelector(".tab.active")?.getBoundingClientRect().toJSON(),
      content: document.querySelector(".content-surface")?.getBoundingClientRect().toJSON(),
    }));
    expect(metrics.documentWidth, `${name}: document must not overflow horizontally`).toBeLessThanOrEqual(metrics.viewport.width + 1);
    expect(metrics.content?.width, `${name}: usable content width`).toBeGreaterThan(300);
    if (metrics.activeTab) {
      expect(metrics.activeTab.left).toBeGreaterThanOrEqual(0);
      expect(metrics.activeTab.right).toBeLessThanOrEqual(metrics.viewport.width + 1);
    }
    this.observations.push({ name, metrics });
  }

  async capture(page: Page, name: string) {
    this.captures++;
    const prefix = join(this.directory, `${String(this.captures).padStart(2, "0")}-${name}`);
    await page.screenshot({ path: `${prefix}.png` });
    await writeFile(`${prefix}.html`, await page.content());
  }

  async save(result: unknown) {
    await mkdir(this.directory, { recursive: true });
    await writeFile(join(this.directory, "checks.json"), JSON.stringify({ result, observations: this.observations, browserErrors: this.errors, consoleErrors: this.consoleErrors, httpErrors: this.httpErrors, networkFailures: this.networkFailures, ...this.failureEvidence() }, null, 2));
  }
}
