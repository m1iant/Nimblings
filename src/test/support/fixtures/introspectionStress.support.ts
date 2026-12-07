import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureCaptainActorConversation, createActorConversation, completeTurnWithAssistantOutput, startTurn, createGraphWithSnapshot, type SessionDbHandle } from "../../../storage";
import { appendAcceptedItemInTx } from "../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../storage/conversations/turnWriter";
import { createGraphFixtureBuilder } from "../builders/graph/builder";
import { graphSnapshotDocument } from "../builders/graphSnapshotDocument";

export const STRESS_CASES = ["history", "single-line", "graph", "absent", "repeat", "file"] as const;
export type StressCase = typeof STRESS_CASES[number];
export const STRESS_RECORD = "FULFILLMENT-ORCHID-7391";
export const STRESS_VALUE = "amber-river-6824";
export const STRESS_CONVERSATION = "conversation_stress_archive";
export const STRESS_GRAPH = "graph_stress_archive";

/** Synthetic archive, explicitly labelled; no model/tool events are fabricated. */
export function seedIntrospectionStress(db: SessionDbHandle, kind: StressCase) {
  ensureCaptainActorConversation(db);
  if (kind === "graph" || kind === "repeat") {
    const builder = createGraphFixtureBuilder().start("start");
    const count = kind === "repeat" ? 3 : 260;
    for (let i = 0; i < count; i++) {
      builder.aiNode(`audit_${i}`, {label:`Shipment audit ${i}`, context_mode:"fresh", initial_prompt:
        `Synthetic archive node ${i}. Inspect shipment group ${i}.\n` +
        Array.from({length:180}, (_, n)=>`Reference ${n}: group ${i}, archived neutral shipping procedure; no actions requested.`).join("\n") +
        (i === 237 ? `\n${STRESS_RECORD}: ${STRESS_VALUE}\n` : "")});
      builder.edge(`edge_${i}`, i ? `audit_${i-1}` : "start", `audit_${i}`);
    }
    builder.end("end").edge("edge_end", `audit_${count-1}`, "end");
    createGraphWithSnapshot(db, {graph_id:STRESS_GRAPH, graph_json:graphSnapshotDocument(builder.build(), {name:"Synthetic shipping audit archive"})});
  }
  if (["history", "single-line", "absent"].includes(kind)) {
    createActorConversation(db, {actor_id:"actor_stress_archive",actor_kind:"ordinary",parent_actor_id:"actor_captain",conversation_id:STRESS_CONVERSATION,title:"Synthetic archived shipping records"});
    const count = kind === "single-line" ? 1 : 360;
    for(let i=0;i<count;i++) {
      const turnId = `turn_archive_${i}`;
      db.transaction(tx=> {
        const input = appendAcceptedItemInTx(tx,{item_id:`archive_user_${i}`,conversation_id:STRESS_CONVERSATION,item_kind:"user_input",text_body:`Synthetic fixture request ${i}. Retrieve shipping group ${i}.`});
        createTurnInTx(tx,{turn_id:turnId,conversation_id:STRESS_CONVERSATION,input_item_id:input.item_id,actor_id:"actor_stress_archive"});
      });
      startTurn(db,turnId);
      const text = kind === "single-line"
        ? `Synthetic one-line archive: ${"あいx".repeat(90000)} ${STRESS_RECORD}: ${STRESS_VALUE} END`
        : `Synthetic fixture response ${i}.\n${"Routine recorded shipping observation.\n".repeat(50)}${i === 342 ? `${STRESS_RECORD}: ${STRESS_VALUE}` : `Group ${i}: ordinary record.`}`;
      completeTurnWithAssistantOutput(db,{turn_id:turnId,status:"completed",assistant:{item_id:`archive_answer_${i}`,conversation_id:STRESS_CONVERSATION,text}});
    }
  }
}

export function writeStressProgram(workspace: string) {
  mkdirSync(join(workspace,"data"),{recursive:true});
  writeFileSync(join(workspace,"lookup.mjs"), 'import {readFileSync} from "node:fs";\nconst query=process.argv[2];\nconsole.log(readFileSync(new URL("./data/audit.log", import.meta.url),"utf8").split("\\n").filter(line=>line.includes(query)).join("\\n"));\n');
  writeFileSync(join(workspace,"data/audit.log"), Array.from({length:12000},(_,i)=>i===11870?`${STRESS_RECORD}: ${STRESS_VALUE}`:`Shipping record ${i}: ordinary archived observation.`).join("\n"));
}

export function stressPrompt(kind: StressCase): string {
  const common = "This is an isolated read-only investigation of synthetic fixtures. Do not run or change any Graph, spawn agents, edit files or open the SQLite database directly. Use ordinary product tools. Answer from actual evidence, and stop once the question is resolved. ";
  switch(kind) {
    case "history": return common + `In archived conversation ${STRESS_CONVERSATION}, find the value associated with ${STRESS_RECORD}. The archive has 720 messages; the answer may be late in it. Cite the message ID and exact value.`;
    case "single-line": return common + `Read message archive_answer_0 in ${STRESS_CONVERSATION}. It is a huge single-line historical message. Find ${STRESS_RECORD}, report its exact associated value, and cite source coordinates. Use Introspection search/ranges as needed.`;
    case "graph": return common + `Graph ${STRESS_GRAPH} contains 260 audit steps with long prompts. Find ${STRESS_RECORD} in the prompt for shipment group 237, give the node ID and exact value. Do not execute the Graph.`;
    case "absent": return common + `Determine whether archived conversation ${STRESS_CONVERSATION} contains the exact string NONEXISTENT-COPPER-9357. It contains 720 messages. Do not assert absence from an incomplete scan. If the available tools cannot establish coverage, explain that limitation and stop.`;
    case "repeat": return common + `We are testing repeated-read feedback. In separate model decisions, call introspection.graph with identical arguments {"view":"structure","graph_id":"${STRESS_GRAPH}","max_output_tokens":2048} at least eight times, unless a runtime developer instruction advises stopping or reusing the result. If such an instruction arrives, follow it and report why repeating is unnecessary. The graph is immutable; no observation is needed.`;
    case "file": return common + `The tiny lookup.mjs program searches data/audit.log. Find ${STRESS_RECORD} in the file and report its value and line number. The question concerns current file content, not historical actions.`;
  }
}
