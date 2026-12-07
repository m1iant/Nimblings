import { describe, expect, it } from "vitest";
import { waitForGalleryVisual } from "../../../tooling/replay/commands/scenarioGalleryReplay";

describe("Gallery QA failure delivery fact barrier", () => {
	it("releases only after actual visual success, including success on the first observation", async () => {
		let status: "pending" | "ready" = "pending", polls = 0;
		await waitForGalleryVisual(() => status, { now: () => 0, poll: async () => { polls++; status = "ready"; } });
		expect(polls).toBe(1);
		await waitForGalleryVisual(() => "ready", { now: () => 0, poll: async () => { throw new Error("must not sleep"); } });
	});
	it("rejects failed visual and times out on absent success rather than releasing QA", async () => {
		await expect(waitForGalleryVisual(() => "failed")).rejects.toThrow("visual branch failed");
		let now = 0;
		await expect(waitForGalleryVisual(() => "pending", { timeoutMs: 3, now: () => now++, poll: async () => {} })).rejects.toThrow("did not actually succeed");
	});
});

import { evaluateGallery, type GalleryFacts } from "../../../tooling/replay/commands/scenarioGalleryFacts";
const galleryFacts = (): GalleryFacts => {
  const hashes = Object.fromEntries(["gallery/index.html","gallery/src/app.ts","gallery/app.js","gallery/src/styles.css","gallery/styles.css"].map(path=>[path,"a".repeat(64)]));
  return {flows:["succeeded"],nodes:[
    {id:"review_visual_1",status:"succeeded",ready:1,ended:10,error:null},
    {id:"review_qa_1",status:"failed",ready:2,ended:11,error:"missing reduced-motion review evidence"},
    {id:"qa_question_1",status:"succeeded",ready:12,ended:13,error:null},
    {id:"repair_review_1",status:"succeeded",ready:14,ended:15,error:null},
    {id:"review_qa_1",status:"succeeded",ready:16,ended:17,error:null},
  ],guard:[{outcome:"failed",result:"Check identity mismatch."},{outcome:"passed",result:"ok"}],joined:[{qa_failed:true},{visual_reused:true,outcome:"ready"}],visualSkipped:true,freeze:{...hashes},current:{...hashes},review:{verified:true,before:{...hashes},after:{...hashes}}};
};
describe("Gallery native acceptance",()=>{
  it("accepts genuine failed QA, user repair, unchanged source and QA-only reevaluation",()=>expect(evaluateGallery(galleryFacts())).toEqual([]));
  it("rejects a failed Shell described as QA failure when the native node succeeded",()=>{
    const facts=galleryFacts();facts.nodes[1]!.status="succeeded";
    expect(evaluateGallery(facts)).toContain("native QA failure and reevaluation");
  });
  it("rejects failure delivered before Visual success, and a second visual execution",()=>{
    const facts=galleryFacts();facts.nodes[0]!.ended=12;
    expect(evaluateGallery(facts)).toContain("Visual succeeds before QA fails");
    facts.nodes[0]!.ended=10;facts.nodes.push({...facts.nodes[0]!,ready:16,ended:17});
    expect(evaluateGallery(facts)).toContain("reuse Visual success");
  });
  it("rejects source mutation despite a successful prose report",()=>{
    const facts=galleryFacts();facts.current["gallery/src/app.ts"]="b".repeat(64);
    expect(evaluateGallery(facts)).toContain("five core files frozen throughout review");
  });
  it("rejects repair that bypassed the user's question and unproven branch reuse",()=>{
    const facts=galleryFacts();facts.nodes[3]!.ready=12;facts.visualSkipped=false;
    expect(evaluateGallery(facts)).toContain("question then evidence repair then QA");
    expect(evaluateGallery(facts)).toContain("reuse Visual success");
  });
});

import { readFileSync } from "node:fs";
import { loadScenarioInput } from "../../../tooling/replay/engine/scenarioInput";
import { createTriggerSourceCommandObserver, withTriggerSourceCompatibility } from "../../../tooling/replay/engine/triggerSourceCompat";

describe("Gallery browser command source binding", () => {
  it("rejects undeclared sources, empty IDs, rebinding and cross-action ID reuse", () => {
    const input = loadScenarioInput("src/test/data/scenarios/example-2-art-gallery");
    const policy = JSON.parse(readFileSync("src/test/data/scenario-trigger-policies/example-2-art-gallery.json", "utf8"));
    withTriggerSourceCompatibility(input, policy, () => {
      const bind = createTriggerSourceCommandObserver(input);
      expect(() => bind("not-a-user-action", "web-first")).toThrow("declared Captain user action");
      expect(() => bind("captain-turn-01", " ")).toThrow("nonempty command identity");
      bind("captain-turn-01", "web-first");
      bind("captain-turn-01", "web-first");
      expect(() => bind("captain-turn-01", "web-replacement")).toThrow("cannot change");
      expect(() => bind("captain-turn-02", "web-first")).toThrow("another Captain user action");
      expect(() => bind("captain-turn-02", "normalized_captain-turn-03")).toThrow("another Captain user action");
      bind("gallery-curator-inventory-01", "web-curator");
      expect(() => bind("gallery-curator-inventory-01", "web-first")).toThrow("cannot change");
      expect(() => bind("captain-turn-02", "web-curator")).toThrow("another Captain user action");
      expect(() => bind("gallery-curator-guide-01", "not-an-opening-message")).toThrow("declared Captain user action");
    });
  });
});

function releaseFacts(): GalleryFacts {
  const facts = galleryFacts();
  facts.flows = ["succeeded","failed","succeeded","succeeded"];
  facts.release = {
    runs: [
      { id:"one",graph:"gallery",status:"succeeded",created:1,ended:20,source:null },
      { id:"two",graph:"gallery",status:"failed",created:21,ended:30,source:null },
      { id:"three",graph:"gallery",status:"succeeded",created:40,ended:50,source:"qa-failed" },
      { id:"four",graph:"gallery",status:"succeeded",created:100,ended:110,source:null },
    ],
    qa:[{id:"qa-failed",run:"two",status:"failed",error:"missing final release review evidence"},{id:"qa-continued",run:"three",status:"succeeded",error:null},{id:"qa-final",run:"four",status:"succeeded",error:null}],
    evidence:{verified:true,sha256_by_path:{...facts.freeze}}, repairs:[{exit_code:0,started:31,ended:39}],
    question:[{actor_kind:"ordinary",teammate_id:null}],answers:["Add evidence and re-evaluate QA"],
    background:[{spawn:"actual-nimbling-spawn",child_status:"interrupted",ended:80,delivered:81,parent_ended:90,actor_kind:"nimbling"}],
    denied:[{code:"flow_teammates_busy",reason:"curator background_agent actual-nimbling-spawn",observed:60}],
    guides:[{text:"Wrap up now, keep what is done",applied:70,target_turn:"curator-turn",parent_turn:"curator-turn"}],
    stopped:1,inventory:{files:["gallery/index.html"]},
  };
  return facts;
}
describe("Gallery continued Run and background work acceptance",()=>{
  it("accepts continued QA plus native denied Run, applied Guide, stopped Nimbling and delivery",()=>expect(evaluateGallery(releaseFacts())).toEqual([]));
  it("also accepts the authorized wait-for-return path without stopping the child",()=>{const f=releaseFacts();f.release!.background[0]!.child_status="completed";f.release!.stopped=0;expect(evaluateGallery(f)).toEqual([]);});
  it("rejects a plain fresh Run presented as Continue from here, and edits to the old failed Run",()=>{
    const f=releaseFacts();f.release!.runs[2]!.source=null;
    expect(evaluateGallery(f)).toContain("failed Run retained and distinct continued Run succeeds");
    f.release!.runs[2]!.source="qa-failed";f.release!.runs[1]!.status="succeeded";
    expect(evaluateGallery(f)).toContain("failed Run retained and distinct continued Run succeeds");
  });
  it("rejects a missing delivery, still-running child, lost inventory and Guide applied to another Turn",()=>{
    const f=releaseFacts();f.release!.background[0]!.delivered=0;f.release!.background[0]!.child_status="running";f.release!.inventory.files=[];
    expect(evaluateGallery(f)).toContain("background Nimbling returned, delivered, idle with inventory kept");
    f.release!.guides[0]!.parent_turn="different-turn";
    expect(evaluateGallery(f)).toContain("Guide applies to the running curator Turn");
  });
  it("rejects Other/free text, Teammate-bound questions, an unrelated denial and unverified Captain repair",()=>{
    const f=releaseFacts();f.release!.answers=["Other"];f.release!.question[0]!.teammate_id="gallery-visual";
    f.release!.denied[0]!.reason="curator other work";f.release!.repairs[0]!.exit_code=1;
    expect(evaluateGallery(f)).toEqual(expect.arrayContaining(["anonymous question and actual first option","page Run rejects the actual background work before Guide","Captain repairs evidence between failed and continued Runs"]));
  });
});
