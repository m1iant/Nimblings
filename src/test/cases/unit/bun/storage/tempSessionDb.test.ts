import { existsSync } from "node:fs";
import { dirname } from "node:path";

import { describe, expect, it } from "vitest";

import {
	ensureCaptainActorConversation,
	type SessionDbHandle,
} from "../../../../../storage";
import { openTempSessionDb as openFromAppServerHarness } from "../../../../support/harnesses/appServerHarness";
import {
	openTempSessionDb as openFromFlowHarness,
	reopenTempSessionDb as reopenFromFlowHarness,
} from "../../../../support/harnesses/flowHarness";
import {
	openTempSessionDb as openFromStorageHarness,
	reopenStorageTempSessionDb,
	reopenTempSessionDb as reopenFromStorageHarness,
} from "../../../../support/harnesses/storageHarness";
import {
	closeTempSessionDb,
	openTempSessionDbSync,
} from "../../../../support/storage/tempSessionDbHooks";
import {
	closeTempSessionDbsOfCase,
	removeClosedTempSessionDirs,
} from "../../../../support/storage/tempSessionDb";

function isOpen(db: SessionDbHandle): boolean {
	try {
		db.sqlite.prepare("SELECT 1").get();
		return true;
	} catch {
		return false;
	}
}

function captainConversationCount(db: SessionDbHandle): number {
	return (
		db.sqlite
			.prepare("SELECT COUNT(*) AS n FROM conversations WHERE conversation_id = ?")
			.get("conversation_captain") as { n: number }
	).n;
}

describe("temporary Session databases shared by the test harnesses", () => {
	it("reopens a database through any harness entry, whichever entry opened it", async () => {
		const opened = await openFromAppServerHarness("session_cross_entry");
		ensureCaptainActorConversation(opened);
		const viaFlow = await reopenFromFlowHarness(opened);
		expect(isOpen(opened)).toBe(false);
		expect(viaFlow).not.toBe(opened);
		expect(viaFlow.session.session_id).toBe("session_cross_entry");
		expect(viaFlow.session.db_path).toBe(opened.session.db_path);
		const viaStorage = await reopenFromStorageHarness(viaFlow);
		expect(isOpen(viaFlow)).toBe(false);
		const viaStorageAlias = await reopenStorageTempSessionDb(viaStorage);
		expect(isOpen(viaStorage)).toBe(false);
		expect(captainConversationCount(viaStorageAlias)).toBe(1);
	});

	it("reopens a database opened synchronously", async () => {
		const opened = openTempSessionDbSync();
		ensureCaptainActorConversation(opened);
		const reopened = await reopenFromFlowHarness(opened);
		expect(isOpen(opened)).toBe(false);
		expect(captainConversationCount(reopened)).toBe(1);
	});

	it("closes one database at once, removes its directory, and refuses a second close", async () => {
		const closing = await openFromStorageHarness();
		const kept = await openFromFlowHarness();
		const dir = dirname(closing.session.db_path);
		closeTempSessionDb(closing);
		expect(isOpen(closing)).toBe(false);
		expect(existsSync(dir)).toBe(false);
		expect(isOpen(kept)).toBe(true);
		expect(() => closeTempSessionDb(closing)).toThrow("not tracked");
		await expect(reopenFromStorageHarness(closing)).rejects.toThrow("not tracked");
	});

	it("opens through all three harness entries in one case, each in its own directory", async () => {
		const fromAppServer = await openFromAppServerHarness("session_app_server_entry");
		const fromFlow = await openFromFlowHarness();
		const fromStorage = await openFromStorageHarness();
		const dirs = [fromAppServer, fromFlow, fromStorage].map((db) => dirname(db.session.db_path));
		expect(new Set(dirs).size).toBe(3);
		ensureCaptainActorConversation(fromFlow);
		closeTempSessionDb(fromFlow);
		expect(isOpen(fromAppServer)).toBe(true);
		expect(isOpen(fromStorage)).toBe(true);
		expect(captainConversationCount(fromAppServer)).toBe(0);
		expect(captainConversationCount(fromStorage)).toBe(0);
		await closeTempSessionDbsOfCase();
		expect(isOpen(fromAppServer)).toBe(false);
		expect(isOpen(fromStorage)).toBe(false);
		expect(dirs.slice(0, 1).concat(dirs.slice(2)).every((dir) => existsSync(dir))).toBe(true);
		removeClosedTempSessionDirs();
		expect(dirs.some((dir) => existsSync(dir))).toBe(false);
	});
});

// These two cases run in order: the second observes what the real per-case
// cleanup did after the first.
describe("per-case cleanup of temporary Session databases", () => {
	const leftOpen: SessionDbHandle[] = [];

	it("leaves two databases open at the end of a case", async () => {
		leftOpen.push(await openFromAppServerHarness("session_left_open"), await openFromFlowHarness());
		expect(leftOpen.every(isOpen)).toBe(true);
	});

	it("finds the previous case's databases closed, with directories kept until the file ends", async () => {
		expect(leftOpen).toHaveLength(2);
		const dirs = leftOpen.map((db) => dirname(db.session.db_path));
		expect(leftOpen.some(isOpen)).toBe(false);
		expect(dirs.every((dir) => existsSync(dir))).toBe(true);
		await expect(reopenFromFlowHarness(leftOpen[0]!)).rejects.toThrow("not tracked");
		removeClosedTempSessionDirs();
		expect(dirs.some((dir) => existsSync(dir))).toBe(false);
	});
});
