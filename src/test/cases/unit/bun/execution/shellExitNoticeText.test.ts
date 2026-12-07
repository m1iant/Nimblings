import { describe, expect, it } from "vitest";

import { SHELL_EXIT_NOTICE_TEXT } from "../../../../../execution/agents/captainRuntimeNotices";

// What the notice of a background command says when its end is not known. All the "outcome unknown" texts give one stance: say
// what is not known, say nothing was rerun, tell the model to look at the effects first. The notice does not authorize a rerun
// or a replacement; whether to run it again follows from what the user asked for.

describe("the notice of a background command that was lost", () => {
	const text = SHELL_EXIT_NOTICE_TEXT({ processRef: "process_1", command: "sh deploy.sh", end: { kind: "unknown" } });

	it("says nothing is known about how it ended and that nothing was rerun", () => {
		expect(text).toContain("was lost: the runtime no longer holds it");
		expect(text).toContain("it is not known whether it finished, how it ended, or whether the process is still running");
		expect(text).toContain("nothing was rerun");
	});

	it("asks for a look at what it wrote and the process, and does not offer to start a replacement", () => {
		expect(text).toContain("Look at what it wrote and check for the process before relying on it");
		expect(text).not.toMatch(/starting a replacement|start it again|start a replacement/i);
	});
});

describe("a stop notice's output snapshot", () => {
	it("does not claim final silence while the process may still write its last output", () => {
		const text = SHELL_EXIT_NOTICE_TEXT({ processRef: "process_1", command: "sh recount.sh", end: { kind: "stopped" } });
		expect(text).toContain("No output was captured in this notice. Check the process for final output.");
		expect(text).not.toContain("It wrote no output.");
	});
	it("keeps captured stop diagnostics and ordinary terminal output facts", () => {
		const stopped = SHELL_EXIT_NOTICE_TEXT({ processRef: "process_1", command: "sh recount.sh", end: { kind: "stopped" }, stderrTail: "Terminated: 15\n" });
		expect(stopped).toContain("Last of stderr:\nTerminated: 15");
		expect(stopped).not.toContain("No output");
		expect(SHELL_EXIT_NOTICE_TEXT({ processRef: "process_1", command: "true", end: { kind: "exited", exitCode: 0 } })).toContain("It wrote no output.");
	});
});
