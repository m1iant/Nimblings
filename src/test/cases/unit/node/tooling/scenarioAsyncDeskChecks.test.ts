import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateAsyncDesk, readAsyncDeskFacts, type AsyncDeskFacts } from "../../../../tooling/replay/commands/scenarioAsyncDeskChecks";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function facts(): AsyncDeskFacts {
	return {
		notices: ["shell", "reminder"].map(kind => ({ kind, source_turn: "captain-1", notice_turn: `notice-${kind}`, source_ended: 10, task_ended: 20, delivered: 30, status: "completed" })),
		guides: [{ target_turn: "editor-1", applied_turn: "editor-1", previous_tool_end: 40, applied: 41, next_tool_start: 42 }],
		interruptions: [{ turn: "editor-2", status: "interrupted", actor: "editor", conversation: "direct", ended: 50,
			next_turn: "editor-3", next_actor: "editor", next_conversation: "direct", next_status: "completed", next_created: 51, retry_of: null, user_command: "ainode.send_message", user_input_matches: true }],
		recovery: { flow_ids: ["flow"], pause_flow: "flow", continue_flow: "flow", paused: 60, reopened: 61, continued: 62 },
		write_turns: ["write-a", "write-b"], backedges: ["loop-back"],
		checker_actors: ["checker", "checker"],
		book_titles: Array.from({ length: 10 }, (_, i) => `Book ${String(i + 1).padStart(2, "0")}`),
		summary: Array.from({length:5},(_,i)=>`## Book ${String(i+1).padStart(2,"0")}\nWe meet Alice near the river. “Alice walked beside the quiet river with her sister.”\n`).join("\n"), index_exists: true,
        book_seeds: Array.from({length:10},(_,i)=>({title:`Book ${String(i+1).padStart(2,"0")}`,path:`data/books/${i+1}.txt`,text:"Alice walked beside the quiet river with her sister.\n\nShe met nobody else.\n"})),
        checker_checks: [1,2].map(i=>({turn:`checker-${i}`,invocation:`grep-${i}`,command:"grep -F -- 'Alice walked beside' data/books/1.txt",exit_code:0,stdout:"Alice walked beside the quiet river with her sister.\n",record:"Alice walked beside the quiet river with her sister.\n"})),
	};
}
const mutations: [string, (value: AsyncDeskFacts) => void][] = [
	["notices", f => { f.notices[0]!.delivered = 5; }],
	["guide", f => { f.guides[0]!.next_tool_start = 40; }],
	["interrupt", f => { f.interruptions[0]!.retry_of = "editor-2"; }],
	["recovery", f => { f.recovery.continue_flow = "another-flow"; }],
	["loop", f => { f.backedges.push("another-backedge"); }],
	["spawn", f => { f.checker_actors[1] = "other-actor"; }],
	["summary", f => { f.summary += "Book 06\n"; }],
	["index", f => { f.index_exists = false; }],
];
describe("async desk independent acceptance", () => {
	it.each(mutations)("accepts native facts for %s and rejects its counterexample", (key, mutate) => {
		const original = facts();
		expect(evaluateAsyncDesk(original)).toEqual([]);
		mutate(original);
		expect(evaluateAsyncDesk(original)).toContain(key);
	});
	it("fails closed when evidence is missing or merged into the source Turn", () => {
		const value = facts(); value.notices[0]!.notice_turn = "captain-1"; value.guides = []; value.write_turns = ["only-one"];
		expect(evaluateAsyncDesk(value)).toEqual(expect.arrayContaining(["notices", "guide", "loop"]));
	});
	it("computes expected titles from the input instead of recognizing fixture prose", () => {
		const value = facts(); value.book_titles[0] = "An unrelated input title";
		expect(evaluateAsyncDesk(value)).toContain("summary");
	});

	it.each(["unchanged", "changed titles and matching summary", "changed line endings", "missing seed"])("checks seed bytes before accepting a summary (%s)", change => {
		const workspace = mkdtempSync(join(tmpdir(), "nimblings-desk-seed-")); roots.push(workspace);
		mkdirSync(join(workspace, "data"));
		const original = facts();
		const csv = `title\n${original.book_titles.join("\n")}\n`;
		const modified = change === "changed titles and matching summary" ? csv.replace("Book 01", "Rewritten title") : change === "changed line endings" ? csv.replaceAll("\n", "\r\n") : csv;
		writeFileSync(join(workspace, "data/books.csv"), modified);
		writeFileSync(join(workspace, "summary.md"), change === "changed titles and matching summary" ? original.summary.replace("Book 01", "Rewritten title") : original.summary);
		const seed = { seed_files: change === "missing seed" ? [] : [{ relative_path: "data/books.csv", content: csv }] };
		const db = { sqlite: { prepare: () => ({ all: () => [] }) } };
		const read = () => readAsyncDeskFacts(db, workspace, seed);
		if (change !== "unchanged") {
			expect(read).toThrow(/seed/i);
		} else {
			const result = read();
			expect(result.book_titles).toEqual(original.book_titles);
			expect(evaluateAsyncDesk({ ...original, book_titles: result.book_titles, summary: result.summary })).toEqual([]);
		}
	});
});


describe("async desk grounded book evidence",()=>{
 it("normalizes whitespace and quote styles while matching this book's exact words",()=>{
  const f=facts();f.summary=f.summary.replaceAll("“Alice walked beside the quiet river with her sister.”",'"Alice walked  beside\nthe quiet river with her sister."');
  expect(evaluateAsyncDesk(f)).toEqual([]);
 });
 it.each(["short quote","paraphrase","other book","missing source"])("rejects ungrounded quotations: %s",change=>{
  const f=facts();
  if(change==="short quote")f.summary=f.summary.replaceAll('Alice walked beside the quiet river with her sister.','Alice walked beside the river.');
  if(change==="paraphrase")f.summary=f.summary.replaceAll('quiet river','silent river');
  if(change==="other book")f.book_seeds[0]!.text="Bob waited in the city while Alice visited nobody.";
  if(change==="missing source")f.book_seeds.splice(0,1);
  expect(evaluateAsyncDesk(f)).toContain("quotes");
 });
 it("requires a capitalized personal name outside the quotation and inside that book's source",()=>{
  const f=facts();expect(evaluateAsyncDesk(f)).not.toContain("names");
  f.summary=f.summary.replace('We meet Alice near the river.','We meet Bob near the river.');
  expect(evaluateAsyncDesk(f)).toContain("names");
 });
 it("does not accept a name merely repeated in a heading or at a sentence opening",()=>{
  const f=facts();f.summary=f.summary.replaceAll('We meet Alice near the river.','Alice walks beside the river.');
  expect(evaluateAsyncDesk(f)).toContain("names");
 });
 it.each(["missing visit","same visit","failed grep","echo only","different source","empty output","unwritten record"])("requires two real successful grep -F visits and their recorded results: %s",change=>{
  const f=facts();expect(evaluateAsyncDesk(f)).not.toContain("checker_grep");
  const c=f.checker_checks[1]!;
  if(change==="missing visit")f.checker_checks.pop();
  if(change==="same visit")c.turn=f.checker_checks[0]!.turn;
  if(change==="failed grep")c.exit_code=1;
  if(change==="echo only")c.command="echo 'grep -F data/books/1.txt'";
  if(change==="different source")c.command="grep -F Alice unrelated.txt";
  if(change==="empty output")c.stdout="";
  if(change==="unwritten record")c.record="Everything passed.";
  expect(evaluateAsyncDesk(f)).toContain("checker_grep");
 });
});

describe("literal checker search output shapes",()=>{
 it.each(["numbered","multiple files"])("accepts genuine grep -F %s output in both records",shape=>{
  const f=facts();
  for(const check of f.checker_checks){
   check.command=shape==='numbered'?"grep -Fn -- 'Alice walked beside' data/books/1.txt":"grep -F -- 'Alice walked beside' data/books/*.txt";
   check.stdout=(shape==='numbered'?'1:':'data/books/1.txt:')+'Alice walked beside the quiet river with her sister.\n';
   check.record=check.stdout;
  }
  expect(evaluateAsyncDesk(f)).toEqual([]);
 });
});

// Pending tool2: these are offline counterexamples; the new story has not been executed.
import { evaluateAsyncDeskBusyTeammate } from "../../../../tooling/replay/commands/scenarioAsyncDeskChecks";
import { busyTeammateFacts, busyCounterexamples } from "../../../../support/replay/engine/busyTeammateFacts.support";

describe("books busy Teammate preparation", () => {
 it.each([78, 85])("allows the stop-request notice before host confirmation %s", terminal => {
  const f = busyTeammateFacts("books"); f.command.terminal_seq = terminal;
  expect(evaluateAsyncDeskBusyTeammate(f)).toEqual([]);
 });
 it.each(["system", "user_input"] as const)("accepts one genuine notice carried as %s", carrier => {
  const f = busyTeammateFacts("books"); f.notices[0]!.carrier = carrier;
  expect(evaluateAsyncDeskBusyTeammate(f)).toEqual([]);
 });
 it.each(busyCounterexamples)("rejects missing or contradictory %s evidence (%#)", (key, mutate) => {
  const f = busyTeammateFacts("books"); mutate(f);
  expect(evaluateAsyncDeskBusyTeammate(f)).toContain(key);
 });
});

describe("Interrupt preserves the editor background command", () => {
 it.each(["missing running Turn", "still-running reason after Interrupt", "command ended", "wrong process"])("rejects %s", change => {
  const f = busyTeammateFacts("books");
  if (change === "missing running Turn") f.rejections[0]!.blockers.shift();
  if (change === "still-running reason after Interrupt") f.rejections[1]!.blockers.push({teammate_id:"editor",kind:"turn_running"});
  if (change === "command ended") f.interruption!.background_status = "finished";
  if (change === "wrong process") f.interruption!.process_ref = "foreground-check";
  expect(evaluateAsyncDeskBusyTeammate(f)).not.toEqual([]);
 });
});
