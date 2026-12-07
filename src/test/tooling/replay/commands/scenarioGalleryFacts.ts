import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type NodeFact = { id: string; status: string; ready: number; ended: number | null; error: string | null };
export type GalleryReleaseFacts = {
  runs: { id: string; graph: string; status: string; created: number; ended: number; source: string | null }[];
  qa: { id: string; run: string; status: string; error: string | null }[];
  evidence: { verified?: boolean; sha256_by_path?: Record<string, string> };
  repairs: { exit_code: number | null; started: number; ended: number }[];
  question: { actor_kind: string; teammate_id: string | null }[];
  answers: string[];
  background: { spawn: string; child_status: string; ended: number; delivered: number; parent_ended: number; actor_kind: string }[];
  denied: { code: string; reason: string; observed: number }[];
  guides: { text: string; applied: number; target_turn: string; parent_turn: string }[];
  stopped: number;
  inventory: { files?: string[] };
};

export type GalleryFacts = {
  flows: string[];
  release?: GalleryReleaseFacts;
  visualSkipped: boolean;
  nodes: NodeFact[];
  guard: { outcome: string; result: string }[];
  joined: { qa_failed?: boolean; visual_reused?: boolean; outcome?: string }[];
  freeze: Record<string, string>;
  current: Record<string, string>;
  review: { verified?: boolean; before?: Record<string, string>; after?: Record<string, string> };
};

/** Native node outcomes and files, not the authored assistant's success claims. */
export function evaluateGallery(facts: GalleryFacts): string[] {
  const failures: string[] = [];
  const nodes = (id: string) => facts.nodes.filter(n => n.id === id);
  const visual = nodes("review_visual_1"), qa = nodes("review_qa_1");
  if (!facts.release && (facts.flows.length !== 1 || facts.flows[0] !== "succeeded")) failures.push("one successful Flow");
  if (!facts.guard.some(g => g.outcome === "failed" && g.result.includes("Check identity mismatch.")) || !facts.guard.some(g => g.outcome === "passed")) failures.push("real Guard refusal and repair");
  if (visual.length !== 1 || visual[0]?.status !== "succeeded" || !facts.visualSkipped) failures.push("reuse Visual success");
  if (qa.length !== 2 || qa[0]?.status !== "failed" || !qa[0]?.error?.includes("missing reduced-motion review evidence") || qa[1]?.status !== "succeeded") failures.push("native QA failure and reevaluation");
  if (!visual[0]?.ended || !qa[0]?.ended || visual[0].ended >= qa[0].ended) failures.push("Visual succeeds before QA fails");
  const question = nodes("qa_question_1")[0], repair = nodes("repair_review_1")[0];
  if (!question || question.status !== "succeeded" || !repair || repair.status !== "succeeded" || !qa[0]?.ended || question.ready <= qa[0].ended || !question.ended || repair.ready <= question.ended || !repair.ended || !qa[1] || qa[1].ready <= repair.ended) failures.push("question then evidence repair then QA");
  if (facts.joined.length !== 2 || facts.joined[0]?.qa_failed !== true || facts.joined[1]?.visual_reused !== true || facts.joined[1]?.outcome !== "ready") failures.push("actual join recovery");
  const paths = ["gallery/index.html", "gallery/src/app.ts", "gallery/app.js", "gallery/src/styles.css", "gallery/styles.css"];
  if (Object.keys(facts.freeze).length !== paths.length || facts.review.verified !== true || paths.some(path => !/^[0-9a-f]{64}$/.test(facts.freeze[path] ?? "") || [facts.current, facts.review.before, facts.review.after].some(hashes => hashes?.[path] !== facts.freeze[path]))) failures.push("five core files frozen throughout review");
  if (facts.release) {
    const r = facts.release;
    const [first, failed, continued, final] = r.runs;
    if (r.runs.length !== 4 || new Set(r.runs.map(run => run.id)).size !== 4 || new Set(r.runs.map(run => run.graph)).size !== 1 ||
      r.runs.map(run => run.status).join() !== "succeeded,failed,succeeded,succeeded" || !first || !failed || !continued || !final ||
      continued.source !== r.qa[0]?.id || r.qa[0]?.run !== failed.id || r.qa[1]?.run !== continued.id || r.qa[2]?.run !== final.id)
      failures.push("failed Run retained and distinct continued Run succeeds");
    if (r.qa.length !== 3 || r.qa.map(node => node.status).join() !== "failed,succeeded,succeeded" || !r.qa[0]?.error?.includes("missing final release review evidence"))
      failures.push("real missing release evidence fails QA");
    if (r.repairs.length !== 1 || !failed || !continued || r.repairs.some(repair => repair.exit_code !== 0 || !(failed.ended < repair.started && repair.started < repair.ended && repair.ended < continued.created)))
      failures.push("Captain repairs evidence between failed and continued Runs");
    if (r.evidence.verified !== true || paths.some(path => r.evidence.sha256_by_path?.[path] !== facts.freeze[path]))
      failures.push("release evidence verifies the frozen core");
    if (r.question.length !== 1 || r.question[0]?.actor_kind !== "ordinary" || r.question[0]?.teammate_id !== null || r.answers.join() !== "Add evidence and re-evaluate QA")
      failures.push("anonymous question and actual first option");
    const child = r.background[0], guide = r.guides[0], denied = r.denied[0];
    if (r.background.length !== 1 || !child || child.actor_kind !== "nimbling" || !["completed","interrupted","cancelled"].includes(child.child_status) ||
      !final || !(child.ended < child.delivered && child.delivered < final.created && child.parent_ended < final.created) || !r.inventory.files?.length || (child.child_status === "completed" ? r.stopped !== 0 : r.stopped !== 1))
      failures.push("background Nimbling returned, delivered, idle with inventory kept");
    if (r.denied.length !== 1 || !denied || denied.code !== "flow_teammates_busy" || !denied.reason.includes("curator") || !child || !denied.reason.includes(child.spawn) ||
      !guide || !(denied.observed < guide.applied && guide.applied < child.ended))
      failures.push("page Run rejects the actual background work before Guide");
    if (r.guides.length !== 1 || !guide || guide.text !== "Wrap up now, keep what is done" || guide.target_turn !== guide.parent_turn)
      failures.push("Guide applies to the running curator Turn");
  }
  return failures;
}

/** Read-only at the owning attempt's product-close boundary. */
export function readGalleryFacts(db: { sqlite: { prepare(sql: string): { all(): unknown[] } } }, workspace: string, denials: GalleryReleaseFacts["denied"] = []): GalleryFacts {
  const all = <T>(sql: string) => db.sqlite.prepare(sql).all() as T[];
  const read = (path: string) => JSON.parse(readFileSync(join(workspace, path), "utf8"));
  const freeze = read("gallery/evidence/core-freeze.json").sha256_by_path as Record<string, string>;
  const joined = all<{ body: string }>(`SELECT COALESCE(result.text_body,result.json_body) AS body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id WHERE node.graph_node_id='join_reviews_1' ORDER BY node.ready_event_seq`).map(row => JSON.parse(row.body));
  return {
    flows: all<{ status: string }>("SELECT status FROM flow_runs ORDER BY created_at").map(row => row.status),
    nodes: all<NodeFact>(`SELECT node.graph_node_id AS id,node.status,node.ready_event_seq AS ready,ended.event_seq AS ended,node.error_json AS error FROM node_runs node LEFT JOIN events ended ON ended.subject_id=node.node_run_id AND ended.event_type='node_run.terminal' ORDER BY node.ready_event_seq`),
    guard: all<{ outcome: string; result: string }>(`SELECT checks.outcome,checks.result_json AS result FROM guard_checks checks JOIN node_runs node ON node.node_run_id=checks.node_run_id WHERE node.graph_node_id='verify_build_1' ORDER BY checks.created_at`),
    visualSkipped: (() => { const forks = all<{ body: string }>(`SELECT COALESCE(result.text_body,result.json_body) AS body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id WHERE node.graph_node_id='split_reviews_1' ORDER BY node.ready_event_seq`); return forks.length === 2 && JSON.parse(forks[1]!.body).visual_result === null; })(),
    joined, freeze, current: Object.fromEntries(Object.keys(freeze).map(path => [path, createHash("sha256").update(readFileSync(join(workspace,path))).digest("hex")])),
    release: existsSync(join(workspace,"gallery/evidence/release-review.json")) ? {
      runs: all<GalleryReleaseFacts["runs"][number]>(`SELECT flow.flow_run_id AS id,snapshot.graph_id AS graph,flow.status,created.event_seq AS created,ended.event_seq AS ended,flow.continued_from_node_run_id AS source
        FROM flow_runs flow JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
        JOIN events created ON created.subject_id=flow.flow_run_id AND created.event_type='flow_run.created'
        JOIN events ended ON ended.subject_id=flow.flow_run_id AND ended.event_type='flow_run.terminal' ORDER BY created.event_seq`),
      qa: all<GalleryReleaseFacts["qa"][number]>(`SELECT node_run_id AS id,flow_run_id AS run,status,error_json AS error FROM node_runs WHERE graph_node_id='release_qa_1' ORDER BY ready_event_seq`),
      evidence: read("gallery/evidence/release-review.json"),
      repairs: all<GalleryReleaseFacts["repairs"][number]>(`SELECT json_extract(result.json_body,'$.payload.structured.exit_code') AS exit_code,started.event_seq AS started,ended.event_seq AS ended
        FROM tool_invocations tool JOIN conversation_items result ON result.item_id=tool.result_item_id
        JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns turn ON turn.turn_id=call.turn_id
        JOIN actors actor ON actor.actor_id=turn.actor_id AND actor.actor_kind='captain'
        JOIN events started ON started.operation_id=tool.tool_invocation_id AND started.event_type='operation.running'
        JOIN events ended ON ended.operation_id=tool.tool_invocation_id AND ended.event_type='operation.terminal'
        WHERE tool.tool_id='tool:shell.exec' AND json_extract(result.json_body,'$.payload.structured.command_display') LIKE '%release-review.mjs%'
          AND json_extract(result.json_body,'$.payload.structured.command_display') LIKE '%--create%'`),
      question: all<GalleryReleaseFacts["question"][number]>(`SELECT actor.actor_kind,actor.teammate_id FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id JOIN actors actor ON actor.actor_id=turn.actor_id WHERE node.graph_node_id='qa_question_1'`),
      answers: all<{ answer: string }>(`SELECT answer_json AS answer FROM commands WHERE answer_json LIKE '%qa_recovery%' ORDER BY created_at`).flatMap(row=>JSON.parse(row.answer).answers.qa_recovery.answers),
      background: all<GalleryReleaseFacts["background"][number]>(`SELECT spawn.agent_spawn_id AS spawn,child.status AS child_status,actor.actor_kind,ended.event_seq AS ended,published.event_seq AS delivered,parent_ended.event_seq AS parent_ended
        FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id JOIN actors actor ON actor.actor_id=child.actor_id
        JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
        JOIN turns parent ON parent.turn_id=call.turn_id AND parent.node_run_id IS NULL JOIN actors caller ON caller.actor_id=parent.actor_id AND caller.teammate_id='curator'
        JOIN events ended ON ended.subject_id=child.turn_id AND ended.event_type='turn.terminal'
        JOIN agent_spawn_deliveries delivery ON delivery.agent_spawn_id=spawn.agent_spawn_id JOIN events published ON published.subject_id=delivery.item_id AND published.event_type='conversation_item.published'
        JOIN events parent_ended ON parent_ended.subject_id=parent.turn_id AND parent_ended.event_type='turn.terminal' WHERE spawn.mode='background'`),
      denied: denials,
      guides: all<GalleryReleaseFacts["guides"][number]>(`SELECT COALESCE(item.text_body,json_extract(item.json_body,'$.parts[0].text')) AS text,applied.event_seq AS applied,command.target_turn_id AS target_turn,next.turn_id AS parent_turn
        FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id
        JOIN events applied ON applied.subject_id=command.command_id AND applied.event_type='steer.applied'
        JOIN model_calls next ON next.model_call_id=json_extract(applied.payload_json,'$.model_call_id')
        JOIN turns turn ON turn.turn_id=next.turn_id JOIN actors actor ON actor.actor_id=turn.actor_id AND actor.teammate_id='curator'`),
      stopped: all<{ count: number }>(`SELECT count(*) AS count FROM tool_invocations tool JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
        JOIN turns turn ON turn.turn_id=call.turn_id JOIN actors actor ON actor.actor_id=turn.actor_id AND actor.teammate_id='curator'
        JOIN operations operation ON operation.operation_id=tool.tool_invocation_id AND operation.outcome='success' WHERE tool.tool_id='tool:agent.stop'`)[0]!.count,
      inventory: read("gallery/evidence/curator-inventory.json"),
    } : undefined,
    review: read("gallery/evidence/reduced-motion-review.json"),
  };
}
