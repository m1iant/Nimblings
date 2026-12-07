import { describe, expect, it } from "vitest";
import { readNoticeDeliveryStatusSync } from "../../../../../storage";
import { captainShellExitNoticeId } from "../../../../../core";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { resumeReopenedTurn } from "../../../../support/fixtures/server/reopenAssertions.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

// Reopen does not materialize another A/B/C batch. Resume reuses A/B's original input;
// the still-owed C is delivered once after that explicit opening, with no duplicate carrier.
const MARKERS = ["NOTE-A-42", "NOTE-B-42", "(your tool call bg_c)"];
describe("restart: a resumable notice Turn retains its delivery without a startup copy", { timeout: testTime(120_000) }, () => {
	it("restart K34: explicit Resume reads A/B again and opens C, each source has exactly one real carrier", async () => {
		await withRestartHost("notice_turn_cut", async (restart) => {
			restart.startChild();
			const cut = await restart.waitForEvent("notice_turn_cut", 60_000);
			expect(String(cut.notice_text)).toContain(MARKERS[0]);
			expect(String(cut.notice_text)).toContain(MARKERS[1]);
			expect(String(cut.notice_text)).not.toContain(MARKERS[2]);
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			const host = await restart.startNextHost(() => ({ text: "read it" }));
			const db = host.db!, sourceTurnId = String(cut.turn_id);
			expect((await restart.conversation()).retryable_interrupted_turn_id).toBe(sourceTurnId);
			const receipts = () => db.sqlite.prepare("SELECT notice_id,item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all() as Array<{ notice_id: string; item_id: string }>;
			const original = receipts();
			expect(original).toHaveLength(2);
			expect(runRequests()).toHaveLength(0);
			const cTool = db.sqlite.prepare("SELECT tool.tool_invocation_id FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE json_extract(item.json_body,'$.model_tool_call_id')='bg_c'").get() as { tool_invocation_id: string };
			const cNotice = captainShellExitNoticeId(cTool.tool_invocation_id);
			expect(readNoticeDeliveryStatusSync(db, { kind: "runtime_notice", id: cNotice })).toEqual({ attempts: 0, counted: false, exhausted: false });
			expect(await resumeReopenedTurn(restart, "captain", { ...cut, conversation_id: "conversation_captain", actor_id: "actor_captain" }, "k34_resume"))
				.toMatchObject({ status: "completed" });
			await waitUntil(() => receipts().length === 3, "C has one actual delivery after Resume");
			await host.context!.captainInteractionService!.waitForIdle?.();
			expect(receipts().map(row => row.notice_id)).toEqual([...original.map(row => row.notice_id), cNotice]);
			expect(receipts().slice(0, 2)).toEqual(original);
			for (const [index, receipt] of receipts().entries()) {
				expect(readNoticeDeliveryStatusSync(db, { kind: "runtime_notice", id: receipt.notice_id })).toEqual({ attempts: 1, counted: true, exhausted: false });
				expect(runRequests().some(call => call.request.input.some(item => item.provenance?.ref === receipt.item_id && item.text.includes(MARKERS[index]!)))).toBe(true);
			}
			expect(runRequests().some(call => requestText(call).includes("The user chose Resume."))).toBe(true);
			restart.assertSound();
			function runRequests() { return restart.model!.requests; }
		});
	});
});
