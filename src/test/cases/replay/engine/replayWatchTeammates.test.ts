import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createTeammateRegistry } from "../../../../config/teammateRegistry";
import {
	captureReplayWatchTeammates,
	restoreReplayWatchTeammates,
} from "../../../tooling/replay/commands/replayWatchTeammates";

describe("replay-watch retained Teammate files", () => {
	const ownedRoots: string[] = [];
	function recordFixtureEvidence(facts: Record<string, unknown>) {
		const line = JSON.stringify({ fixture: "teammates", ...facts });
		console.log(line);
		const evidencePath = process.env.NIMBLINGS_REPLAY_WATCH_TEST_EVIDENCE;
		if (evidencePath) appendFileSync(evidencePath, `${line}\n`);
	}
	function workspace() {
		const root = mkdtempSync(
			resolve(tmpdir(), "nimblings-replay-watch-teammates-"),
		);
		ownedRoots.push(root);
		recordFixtureEvidence({ runnerPid: process.pid, workspace: root });
		return root;
	}
	function removeOwnedRoot(root: string) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
		recordFixtureEvidence({ cleanedWorkspace: root });
	}
	afterEach(() => {
		for (const root of ownedRoots.splice(0)) {
			if (existsSync(root)) removeOwnedRoot(root);
		}
	});

	it("restores current runtime definitions and their exact bytes after source cleanup", async () => {
		const source = workspace();
		const retained = workspace();
		const registry = createTeammateRegistry();
		const context = {
			projectRoot: source,
			sessionId: "session_watch",
		};
		await registry.create(
			{
				projectRoot: source,
				id: "gallery-visual",
				name: "Visual",
				description: "Designs the Gallery effects.",
				prompt: "Design four distinct effects.",
			},
			context,
		);
		await registry.create(
			{
				projectRoot: source,
				id: "gallery-qa",
				name: "QA",
				description: "Reviews real screenshot evidence.",
				prompt: "Inspect all four real effect screenshots.",
			},
			context,
		);
		await registry.update(
			{
				projectRoot: source,
				id: "gallery-visual",
				patch: {
					name: "Gallery Visual Design",
					prompt: "Design accessible effects — color and motion.",
				},
			},
			context,
		);
		const teammates = resolve(source, ".nimblings", "teammates");
		const visualFile = resolve(teammates, "gallery-visual.md");
		// File-backed definitions may contain formatting that DTO serialization
		// cannot retain. The presentation must preserve it without normalization.
		writeFileSync(
			visualFile,
			readFileSync(visualFile, "utf8").replaceAll("\n", "\r\n"),
		);
		writeFileSync(
			resolve(teammates, "invalid.md"),
			"Invalid runtime definition\r\n",
		);
		writeFileSync(
			resolve(teammates, "notes.txt"),
			"Not a Teammate definition.",
		);
		mkdirSync(resolve(teammates, "nested"));
		writeFileSync(
			resolve(teammates, "nested", "unused.md"),
			"Not discovered by the registry.",
		);
		writeFileSync(
			resolve(source, "application.txt"),
			"Unrelated generated application.",
		);
		const before = await registry.load(source);
		const expectedBytes = new Map(
			["gallery-qa.md", "gallery-visual.md", "invalid.md"].map((name) => [
				name,
				readFileSync(resolve(teammates, name)),
			]),
		);

		const captured = captureReplayWatchTeammates(source);
		removeOwnedRoot(source);
		expect(await registry.list(retained)).toEqual([]);
		restoreReplayWatchTeammates(retained, captured);

		const restoredRoot = resolve(retained, ".nimblings", "teammates");
		expect(readdirSync(restoredRoot).sort()).toEqual([...expectedBytes.keys()]);
		for (const [name, bytes] of expectedBytes) {
			expect(readFileSync(resolve(restoredRoot, name))).toEqual(bytes);
		}
		const after = await registry.load(retained);
		expect(
			after.teammates.map(({ id, name, prompt, definitionHash }) => ({
				id,
				name,
				prompt,
				definitionHash,
			})),
		).toEqual(
			before.teammates.map(({ id, name, prompt, definitionHash }) => ({
				id,
				name,
				prompt,
				definitionHash,
			})),
		);
		expect(after.byId.get("gallery-visual")?.name).toBe(
			"Gallery Visual Design",
		);
		expect(after.byId.get("gallery-visual")?.sourcePath).toBe(
			resolve(restoredRoot, "gallery-visual.md"),
		);
		expect(after.diagnostics.map(({ code }) => code)).toEqual([
			"teammate.frontmatter.missing",
		]);
		expect(
			await registry.resolveRefs({
				projectRoot: retained,
				refs: [
					{ teammateId: "gallery-visual" },
					{ teammateId: "gallery-qa" },
				],
			}),
		).toMatchObject({
			ok: true,
			refs: [{ displayName: "Gallery Visual Design" }, { displayName: "QA" }],
		});
		expect(existsSync(resolve(retained, "application.txt"))).toBe(false);
	});

	it("restores same-named team and local files in separate directories", () => {
		const source = workspace();
		const retained = workspace();
		for (const dir of ["teammates", "teammates.local"]) {
			mkdirSync(resolve(source, ".nimblings", dir), { recursive: true });
			writeFileSync(resolve(source, ".nimblings", dir, "writer.md"), dir);
		}
		restoreReplayWatchTeammates(retained, captureReplayWatchTeammates(source));
		for (const dir of ["teammates", "teammates.local"]) {
			expect(readFileSync(resolve(retained, ".nimblings", dir, "writer.md"), "utf8")).toBe(dir);
		}
	});

	it("keeps a Scenario with no Teammate directory empty", async () => {
		const source = workspace();
		const retained = workspace();
		const captured = captureReplayWatchTeammates(source);
		removeOwnedRoot(source);
		restoreReplayWatchTeammates(retained, captured);
		expect(captured).toEqual([]);
		expect(existsSync(resolve(retained, ".nimblings", "teammates"))).toBe(false);
		expect(await createTeammateRegistry().list(retained)).toEqual([]);
	});

	it("propagates a broken Teammate directory instead of presenting a silent empty snapshot", () => {
		const source = workspace();
		mkdirSync(resolve(source, ".nimblings"));
		writeFileSync(
			resolve(source, ".nimblings", "teammates"),
			"Not a directory.",
		);
		expect(() => captureReplayWatchTeammates(source)).toThrow();
	});
});
