import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readTeammateBusyReasonsSync, readShellProcessEndConfirmationSync, recoverSessionStartup, type SessionDbHandle } from "../../../../../storage";
import { openSessionDbSync } from "../../../../../storage/sessions/sessionDb";
import { addTeammate, addTurn, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { worldOver } from "../../../../support/fixtures/storage/noticeCarrierFixture";

// A process that was still running when the host died is lost at the next start: nothing states that it ended, so it stays unknown and
// that loss and its notice do not reserve its Teammate (the live caller Turn still does). Facts are written with the clock of 2030-01-01; the startup recovery is given
// 2030-06-01 as the time it observes, so nothing depends on the real clock.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const noHost = { heldProcessRefs: new Set<string>() };
const OBSERVED = "2030-06-01T00:00:00.000Z";

function seedRunningProcess(db: SessionDbHandle): string {
	const world = worldOver(db);
	const ada = addTeammate(world, "ada");
	const turn = addTurn(world, ada, "ada_work");
	return startAsyncShell(world, turn, "ada_running").processRef;
}

describe("a process still running when the host died", () => {
	it("stays unknown after restart without reserving the Teammate; its separate live caller still does", () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-lost-process-"));
		roots.push(root);
		const created = openSessionDbSync({ project_root: root, session_id: "current", create_if_missing: true }).db;
		const ref = seedRunningProcess(created);
		created.close();
		const reopened = openSessionDbSync({ project_root: root, session_id: "current", create_if_missing: false }).db;
		try {
			recoverSessionStartup({ db: reopened, now: () => OBSERVED });
			expect(reopened.sqlite.prepare("SELECT json_extract(diagnostics_json,'$.code') AS code FROM shell_processes WHERE process_ref=?").get(ref)).toEqual({ code: "process_loss_unknown" });
			expect(readShellProcessEndConfirmationSync(reopened, ref)).toBeUndefined();
			// The caller is genuinely running; neither unknown nor the recovery-written loss notice is a busy reason.
			expect(readTeammateBusyReasonsSync(reopened, ["ada"], noHost).get("ada")?.map((reason) => `${reason.kind}:${reason.state}`)).toEqual(["turn_running:running"]);
		} finally { reopened.close(); }
	});
});
