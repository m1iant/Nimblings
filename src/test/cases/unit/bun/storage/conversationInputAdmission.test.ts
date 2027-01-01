import {
	closeSync,
	mkdtempSync,
	readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	CONVERSATION_INPUT_LIMITS,
	parseModelInputContent,
	parseTransportConversationInput,
	type ModelInputImagePart,
	type TransportConversationInput,
} from "../../../../../core/contracts/conversationInput";
import { admitCaptainUserMessageCommand } from "../../../../../server/captain/captainQueueAuthority";
import { readMessageDetail } from "../../../../../server/conversations/messagePages";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { readCaptainQueueOwnedWork } from "../../../../../server/captain/captainMessageQueue";
import { handleAppServerNodeHttpRequest } from "../../../../../server/http/server";
import { prepareArtifactContentResponse } from "../../../../../server/http/artifactContentResponse";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import {
	readAcceptedInputContentSync,
	createSessionImageResolver,
	submitConversationInputCommand,
	openSessionDb,
	closeSessionDb,
	ensureCaptainActorConversation,
	ensureTeammateConversation,
	createAINodeTurn,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	submitCommand,
	submitTeammateDirectMessage,
	markFlowRunRunning,
	startNodeRun,
	getArtifactSync,
	recoverSessionStartup,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	pinStagedInputUpload,
	stageInputImageUpload,
	stageSmallInputFile,
	cleanupStagedInputUploads,
	INPUT_UPLOAD_LIMITS,
	type StagedInputUpload,
} from "../../../../../storage/commands/inputUploadStaging";
import { setArtifactStoreFailureInjectorForTesting } from "../../../../../storage/operations/artifactStore";
import { submitAINodeUserMessage } from "../../../../../execution/flowRuns/nodes/aiNodeMessage";
import type { ExecutionServicesDeps } from "../../../../../execution/types";
import {
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support/builders/graphSnapshotDocument";
import { testTime } from "../../../../support/common/testTime";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const db of handles.splice(0)) {
		cleanupStagedInputUploads(db);
		await closeSessionDb(db);
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture(id = "content"): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-input-content-"));
	roots.push(root);
	const { db } = await openSessionDb({
		session_id: id,
		project_root: root,
		state_dir: root,
	});
	handles.push(db);
	ensureCaptainActorConversation(db, {
		actor_id: "captain",
		conversation_id: "captain_conversation",
	});
	return db;
}
function context(db: SessionDbHandle): AppServerContext {
	return {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
	} as AppServerContext;
}
function input(upload: StagedInputUpload): TransportConversationInput {
	return {
		parts: [
			{
				type: "image",
				artifact_id: upload.artifact_id,
				upload_token: upload.upload_token,
			},
		],
	};
}
function send(
	db: SessionDbHandle,
	content: TransportConversationInput,
	id = "client",
) {
	return submitConversationInputCommand(
		db,
		{
			command_type: "captain.send_message",
			client_command_id: id,
			conversation_id: "captain_conversation",
			input: {},
		},
		content,
	);
}
async function upload(db: SessionDbHandle, bytes = png(), now?: () => number) {
	return stageInputImageUpload(db, Readable.from([bytes]), {
		contentType: "image/png",
		now,
	});
}
function counts(db: SessionDbHandle) {
	return [
		"commands",
		"conversation_items",
		"artifacts",
		"artifact_links",
		"events",
		"turns",
		"node_runs",
	].map(
		(table) =>
			(
				db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n,
	);
}

describe("ordered input admission", () => {
	it.each((["captain", "teammate"] as const).flatMap(lane => (["text", "json-single", "json-multiple"] as const).map(shape => ({ lane, shape }))))("keeps old $lane $shape receipts across both pure-text retry shapes", async ({ lane, shape }) => {
		const db = await fixture();
		const text = "  first\nsecond  ";
		const parts = [{ type: "text" as const, text: "  first" }, { type: "text" as const, text: "second  " }];
		const request = { command_type: lane === "captain" ? "captain.send_message" as const : "ainode.send_message" as const, client_command_id: "old_text",
			conversation_id: lane === "captain" ? "captain_conversation" : ensureTeammateConversation(db, { teammate_id: "reviewer" }).conversation_id, input: {} };
		const accepted = submitCommand(db, { ...request, input: shape === "text" ? { text } : { json: { parts: shape === "json-single" ? [{ type: "text", text }] : parts } } });
		if (accepted.kind !== "accepted") throw new Error(JSON.stringify(accepted));
		const before = counts(db);
		const row = db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(accepted.command.input_item_id);
		for (const content of [undefined, { parts }, { parts: [{ type: "text" as const, text }] }]) {
			expect(submitConversationInputCommand(db, { ...request, input: { text } }, content)).toEqual({ kind: "idempotent", command: accepted.command });
		}
		expect(submitConversationInputCommand(db, { ...request, input: { text: "changed" } }, undefined).kind).toBe("conflict");
		if (lane === "teammate") expect(submitConversationInputCommand(db, { ...request, input: { text: text.trim() } }, undefined).kind).toBe("idempotent");
		if (request.command_type === "captain.send_message") expect(submitConversationInputCommand(db, { ...request, captain_pending_turn: { choice: "abandon_and_send", turn_id: "another_turn", expected_retryable_event_seq: 1 }, input: { text } }, { parts }).kind).toBe("conflict");
		expect(submitConversationInputCommand(db, { ...request, conversation_id: "different", input: { text } }, { parts }).kind).toBe("conflict");
		expect(counts(db)).toEqual(before);
		expect(db.sqlite.prepare("SELECT * FROM conversation_items WHERE item_id=?").get(accepted.command.input_item_id)).toEqual(row);
	});
	it.each([false, true])("uses a text Item and cross-shape idempotency for new pure text, page first=%s", async page => {
		const db = await fixture();
		const text = "  first\nsecond  ";
		const content = { parts: [{ type: "text" as const, text: "  first" }, { type: "text" as const, text: "second  " }] };
		const request = { command_type: "captain.send_message" as const, client_command_id: "new_text", conversation_id: "captain_conversation", input: { text } };
		const first = submitConversationInputCommand(db, request, page ? content : undefined);
		if (first.kind !== "accepted") throw new Error(JSON.stringify(first));
		expect(db.sqlite.prepare("SELECT text_body,json_body FROM conversation_items WHERE item_id=?").get(first.command.input_item_id)).toEqual({ text_body: text, json_body: null });
		expect(submitConversationInputCommand(db, request, page ? undefined : content)).toEqual({ kind: "idempotent", command: first.command });
	});
	it("publishes mixed attachments at original ordinals and keeps clean names on retry", async () => {
		const db = await fixture();
		const image = await stageInputImageUpload(db, Readable.from([png()]), { filename: "dir/café-ticket.png" });
		const file = stageSmallInputFile(db, new Uint8Array(), { filename: "../empty.txt", mime: "text/plain" });
		const content: TransportConversationInput = { parts: [
			...input(image).parts, { type: "text", text: "and" },
			{ type: "file", artifact_id: file.artifact_id, upload_token: file.upload_token },
		] };
		const result = send(db, content);
		if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
		expect(readAcceptedInputContentSync(db, result.command.input_item_id!)?.parts).toMatchObject([
			{ type: "image", filename: "café-ticket.png", part_ordinal: 0 }, { type: "text" },
			{ type: "file", filename: "empty.txt", size_bytes: 0, part_ordinal: 2 },
		]);
		expect(getArtifactSync(db, file.artifact_id)).toMatchObject({ storage_kind: "file", artifact_kind: "user_input_file" });
		expect(send(db, content).kind).toBe("idempotent");
	});
	it("keeps a nested admission token pinned until the outermost commit or rollback", async () => {
		const db = await fixture();
		const staged = await upload(db);
		const before = counts(db);
		expect(() =>
			db.transaction(() => {
				expect(send(db, input(staged)).kind).toBe("accepted");
				const pin = pinStagedInputUpload(
					db,
					staged.artifact_id,
					staged.upload_token,
				);
				pin.release(false);
				throw new Error("outer rollback");
			}),
		).toThrow("outer rollback");
		expect(counts(db)).toEqual(before);
		db.transaction(() => {
			expect(send(db, input(staged)).kind).toBe("accepted");
		});
		expect(() =>
			pinStagedInputUpload(db, staged.artifact_id, staged.upload_token),
		).toThrow(/expired/);
	});
	it("preserves T-I-T-I in one immutable Captain Item and returns only normalized display/byte locators", async () => {
		const db = await fixture();
		const first = await upload(db);
		const second = await upload(db, png(2, 1));
		const content: TransportConversationInput = {
			parts: [
				{ type: "text", text: "Compare " },
				...input(first).parts,
				{ type: "text", text: " with " },
				...input(second).parts,
			],
		};
		const accepted = admitCaptainUserMessageCommand(
			{
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
			},
			{
				clientCommandId: "captain_order",
				messageText: "untrusted projection",
				inputContent: content,
				conversationId: "captain_conversation",
				requestedBy: { actorId: "captain", conversationId: "captain_conversation" },
			},
		);
		expect(accepted.kind).toBe("accepted");
		if (accepted.kind !== "accepted") throw new Error("not accepted");
		const itemId = accepted.persisted.userMessageId as string;
		const stored = readAcceptedInputContentSync(db, itemId);
		const detail = readMessageDetail(context(db), itemId);
		expect(detail).toMatchObject({
			status: "ok",
			body: {
				kind: "text",
				parts: [
					{ type: "text", text: "Compare " },
					{
						type: "image",
						content_url: `/sessions/${db.session.session_id}/artifacts/${first.artifact_id}/content`,
					},
					{ type: "text", text: " with " },
					{ type: "image" },
				],
			},
		});
		expect(JSON.stringify(detail)).not.toContain("upload_token");
		expect(JSON.stringify(detail)).not.toContain('\\"parts\\"');
		const page = await readConversationPage(context(db), "captain_conversation");
		if (page?.status !== "ok") throw new Error("Expected Conversation page.");
		expect(page.queued_inputs[0]?.item.body).toMatchObject({
			kind: "text",
			parts: [
				{ type: "text" },
				{ type: "image" },
				{ type: "text" },
				{ type: "image" },
			],
		});
		expect(stored?.parts.map((part) => part.type)).toEqual([
			"text",
			"image",
			"text",
			"image",
		]);
		expect(stored?.text).toBe("Compare \n with ");
		expect(
			readCaptainQueueOwnedWork(
				{
					db,
					sessionId: db.session.session_id,
					projectRoot: db.session.project_root,
				},
				"captain_conversation",
			)?.input.acceptedInputContent,
		).toEqual(stored?.parts);
		const image = stored?.parts[3] as ModelInputImagePart;
		expect(image).toMatchObject({
			source_item_id: itemId,
			part_ordinal: 3,
			width: 2,
		});
		expect((await createSessionImageResolver(db)(image)).bytes).toEqual(
			png(2, 1),
		);
		expect(getArtifactSync(db, first.artifact_id)?.storage_kind).toBe("file");
		const row = db.sqlite
			.prepare(
				"SELECT text_body,json_body FROM conversation_items WHERE item_id=?",
			)
			.get(itemId) as { text_body: string | null; json_body: string };
		expect(row.text_body).toBeNull();
		expect(row.json_body).not.toContain("upload_token");
		expect(row.json_body).not.toContain("source_item_id");
		expect(
			db.sqlite
				.prepare(
					"SELECT ordinal FROM artifact_links WHERE conversation_item_id=? ORDER BY ordinal",
				)
				.all(itemId),
		).toEqual([{ ordinal: 1 }, { ordinal: 3 }]);
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});

	it("keeps image-only idempotent after token consumption and Session reopen; changed part/detail/target conflicts", async () => {
		let db = await fixture();
		const staged = await upload(db);
		const content = input(staged);
		const accepted = send(db, content);
		expect(accepted.kind).toBe("accepted");
		if (accepted.kind !== "accepted") throw new Error("not accepted");
		const before = counts(db);
		expect(() =>
			pinStagedInputUpload(db, staged.artifact_id, staged.upload_token),
		).toThrow(/Select the image again/);
		expect(send(db, content).kind).toBe("idempotent");
		const unsent = await upload(db);
		const old = db;
		await closeSessionDb(old);
		handles.splice(handles.indexOf(old), 1);
		db = (
			await openSessionDb({
				session_id: old.session.session_id,
				project_root: old.session.project_root,
				state_dir: dirname(old.session.db_path),
				create_if_missing: false,
			})
		).db;
		handles.push(db);
		recoverSessionStartup({ db });
		const retained=pinStagedInputUpload(db,unsent.artifact_id,unsent.upload_token);
		expect(retained.image.artifact_id).toBe(unsent.artifact_id);
		retained.release(false);
		expect(send(db, content).kind).toBe("idempotent");
		expect(
			send(db, {
				parts: [
					{
						...input(staged).parts[0],
						type: "image",
						artifact_id: staged.artifact_id,
						upload_token: "expired_but_ignored",
						detail: "high",
					},
				],
			}).kind,
		).toBe("conflict");
		expect(
			send(db, { parts: [{ type: "text", text: "changed" }, ...content.parts] })
				.kind,
		).toBe("conflict");
		expect(
			send(db, {
				parts: [
					{
						type: "image",
						artifact_id: "artifact_other",
						upload_token: staged.upload_token,
					},
				],
			}).kind,
		).toBe("conflict");
		expect(
			submitConversationInputCommand(
				db,
				{
					command_type: "captain.send_message",
					client_command_id: "client",
					conversation_id: "other",
					input: {},
				},
				content,
			).kind,
		).toBe("conflict");
		expect(counts(db)).toEqual(before);
		expect(send(db, content, "another_client")).toMatchObject({
			kind: "rejected",
			code: "INPUT_UPLOAD_EXPIRED",
		});
	});

	it.each(["before_sql_insert", "after_rename_before_sql_commit"] as const)(
		"rolls back all input/publication/link facts at %s and leaves the original token retryable",
		async (failure) => {
			const db = await fixture();
			const staged = await upload(db);
			const before = counts(db);
			const original = db.transactionImmediate;
			db.transactionImmediate = (fn) =>
				(original as NonNullable<typeof original>)((tx) => {
					setArtifactStoreFailureInjectorForTesting(tx, (point) => {
						if (point === failure)
							throw new Error("injected publication failure");
					});
					return fn(tx);
				});
			expect(() => send(db, input(staged))).toThrow();
			db.transactionImmediate = original;
			expect(counts(db)).toEqual(before);
			expect(getArtifactSync(db, staged.artifact_id)).toBeNull();
			expect(send(db, input(staged)).kind).toBe("accepted");
		},
	);

	it("rejects wrong Session, stale target and consumed published Artifact reuse without orphan publication", async () => {
		const db = await fixture("one");
		const other = await fixture("two");
		const staged = await upload(db);
		const before = counts(db);
		expect(send(other, input(staged))).toMatchObject({
			kind: "rejected",
			code: "INPUT_UPLOAD_EXPIRED",
		});
		expect(
			submitConversationInputCommand(
				db,
				{
					command_type: "captain.send_message",
					client_command_id: "stale",
					conversation_id: "absent",
					input: {},
				},
				input(staged),
			),
		).toMatchObject({ kind: "rejected", code: "conversation_stale" });
		expect(counts(db)).toEqual(before);
		expect(send(db, input(staged)).kind).toBe("accepted");
		const image = readAcceptedInputContentSync(
			db,
			(
				db.sqlite
					.prepare(
						"SELECT input_item_id FROM commands WHERE client_command_id='client'",
					)
					.get() as { input_item_id: string }
			).input_item_id,
		)?.parts[0] as ModelInputImagePart;
		await expect(createSessionImageResolver(other)(image)).rejects.toThrow(
			/Session/,
		);
		await expect(
			createSessionImageResolver(db)({ ...image, sha256: "a".repeat(64) }),
		).rejects.toThrow(/locator/);
	});

	it(
		"queues AINode image input through its real owner",
		async () => {
			const db = await fixture();
			const owner = aiNode(db);
			const staged = await upload(db);
			const content = input(staged);
			const deps = { db } as ExecutionServicesDeps;
			const request = {
				clientCommandId: "ai",
				nodeRunId: "node",
				messageText: "",
				inputContent: content,
				requestedBy: { actorId: "captain" },
			};
			const result = await submitAINodeUserMessage(deps, request);
			expect(result.status).toBe("retry_same");
			expect(
				readAcceptedInputContentSync(db, result.messageId as string)?.parts[0],
			).toMatchObject({
				type: "image",
				artifact_id: staged.artifact_id,
				part_ordinal: 0,
			});
			const before = counts(db);
			await submitAINodeUserMessage(deps, request);
			expect(counts(db)).toEqual(before);
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		},
	);
});

describe("upload bounds and parsing", () => {
	it("accepts JPEG and WebP containers with their detected dimensions", async () => {
		const db = await fixture();
		const jpeg = jpegPixel();
		const jpegUpload = await stageInputImageUpload(db, Readable.from([jpeg]), {
			contentType: "image/jpeg",
		});
		expect(jpegUpload).toMatchObject({
			mime: "image/jpeg",
			width: 1,
			height: 1,
		});
		const webp = Buffer.from(
			"UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==",
			"base64",
		);
		const webpUpload = await stageInputImageUpload(db, Readable.from([webp]), {
			contentType: "image/webp",
		});
		expect(webpUpload).toMatchObject({
			mime: "image/webp",
			width: 1,
			height: 1,
		});
	});

	it("enforces the 50 MiB submission and 100 MiB staged-cache budgets", async () => {
		const db = await fixture();
		const base = png();
		const large = Buffer.concat([
			base.subarray(0, 33),
			chunk("tEXt", Buffer.alloc(19 * 1024 * 1024)),
			base.subarray(33),
		]);
		const staged: StagedInputUpload[] = [];
		for (let index = 0; index < 5; index++)
			staged.push(await upload(db, large));
		expect(
			send(db, {
				parts: staged.slice(0, 3).flatMap((entry) => input(entry).parts),
			}),
		).toMatchObject({ kind: "rejected", code: "CONVERSATION_INPUT_INVALID" });
		expect(counts(db)[2]).toBe(0);
		await expect(upload(db, large)).rejects.toMatchObject({
			code: "INPUT_UPLOAD_CAPACITY",
		});
	}, testTime(30_000));
	it("reads the real Node HTTP handler in-process, preserves JSON limit and uses the normalized content response", async () => {
		const db = await fixture();
		const binary = png();
		async function call(
			url: string,
			bytes: Uint8Array,
			method = "POST",
			headers = {
				"content-type": "image/png",
				"content-length": String(bytes.length),
			},
		) {
			const request = Object.assign(
				Readable.from([bytes.subarray(0, 20), bytes.subarray(20)]),
				{ url, method, headers },
			) as IncomingMessage;
			let status = 0;
			let body = "";
			const response = {
				writeHead(code: number) {
					status = code;
				},
				end(value: string) {
					body = value;
				},
			} as unknown as ServerResponse;
			await handleAppServerNodeHttpRequest(context(db), request, response);
			return { status, body: JSON.parse(body) };
		}
		const created = await call(
			`/sessions/${db.session.session_id}/input-images`,
			binary,
		);
		expect(created.status).toBe(201);
		const staged = created.body as StagedInputUpload;
		expect(created.body).not.toHaveProperty("storage_path");
		expect(counts(db)[2]).toBe(0);
		expect((await call("/sessions/other/input-images", binary)).status).toBe(
			404,
		);
		expect(
			(
				await call(
					`/sessions/${db.session.session_id}/input-images`,
					binary,
					"GET",
				)
			).status,
		).toBe(405);
		expect(
			(
				await call(
					`/sessions/${db.session.session_id}/captain-turns`,
					new Uint8Array(1024 * 1024 + 1),
					"POST",
					{
						"content-type": "application/json",
						"content-length": String(1024 * 1024 + 1),
					},
				)
			).status,
		).toBe(413);
		expect(send(db, input(staged)).kind).toBe("accepted");
		const content = prepareArtifactContentResponse(
			context(db),
			staged.artifact_id,
			undefined,
		);
		expect(content.kind).toBe("file");
		if (content.kind === "file") {
			try {
				expect(readFileSync(content.file_descriptor)).toEqual(binary);
			} finally {
				closeSync(content.file_descriptor);
			}
		}
	});

	it("expires unsent tokens, pins in-flight admission, and preserves live uploads on startup", async () => {
		const db = await fixture();
		let now = Date.now();
		const staged = await upload(db, png(), () => now);
		const pin = pinStagedInputUpload(
			db,
			staged.artifact_id,
			staged.upload_token,
		);
		now += INPUT_UPLOAD_LIMITS.ttlMs + 1;
		expect(pin.readBytes()).toEqual(png());
		pin.release(false);
		expect(send(db, input(staged))).toMatchObject({
			code: "INPUT_UPLOAD_EXPIRED",
		});
		const fresh = await upload(db, png(), () => now);
		recoverSessionStartup({ db });
		expect(send(db, input(fresh)).kind).toBe("accepted");
	});

	it("rejects streamed byte, MIME, pixel and parser limits before storing facts", async () => {
		const db = await fixture();
		await expect(
			stageInputImageUpload(
				db,
				Readable.from([
					new Uint8Array(CONVERSATION_INPUT_LIMITS.maxImageBytes),
					new Uint8Array(1),
				]),
			),
		).rejects.toMatchObject({ code: "INPUT_IMAGE_TOO_LARGE" });
		await expect(
			stageInputImageUpload(db, Readable.from([png()]), {
				contentType: "image/jpeg",
			}),
		).rejects.toMatchObject({ code: "INPUT_IMAGE_INVALID" });
		await expect(upload(db, png(8193, 1))).rejects.toThrow(/dimensions/);
		await expect(upload(db, png(8192, 8192))).rejects.toThrow(/dimensions/);
		await expect(upload(db, Buffer.from("not an image"))).rejects.toThrow(
			/PNG/,
		);
		expect(() =>
			parseTransportConversationInput({ parts: [{ type: "text", text: "" }] }),
		).toThrow();
		expect(() =>
			parseTransportConversationInput({
				parts: [
					{
						type: "image",
						artifact_id: "x",
						upload_token: "t",
						url: "https://example.test/a.png",
					},
				],
			}),
		).toThrow();
		expect(() =>
			parseTransportConversationInput({
				parts: Array.from({ length: 6 }, () => ({
					type: "image",
					artifact_id: "x",
					upload_token: "t",
				})),
			}),
		).toThrow(/five/);
		expect(() =>
			parseModelInputContent([{ type: "image", artifact_id: "x" }]),
		).toThrow();
		expect(() => parseModelInputContent(new Array(1))).toThrow();
		expect(() => parseTransportConversationInput({ parts: [undefined, { type: "text", text: "valid" }] })).toThrow();
		expect(counts(db)[2]).toBe(0);
	});

	it("limits staged image count and rejects malformed container checksums", async () => {
		const db = await fixture();
		for (let index = 0; index < 20; index++) await upload(db);
		await expect(upload(db)).rejects.toMatchObject({
			code: "INPUT_UPLOAD_CAPACITY",
		});
		cleanupStagedInputUploads(db);
		const bad = png();
		bad[20] ^= 1;
		await expect(upload(db, bad)).rejects.toThrow(/checksum/);
	});

	it("accepts image-only and text+image direct messages for a Teammate and resolves them cleanly", async () => {
		const db = await fixture();
		const teammate = ensureTeammateConversation(db, {
			teammate_id: "teammate_vision",
			name: "Vision Reviewer",
		});
		const staged1 = await upload(db);
		const mixed = submitTeammateDirectMessage({
			db,
			conversationId: teammate.conversation_id,
			clientCommandId: "tm_img_mixed",
			text: "Inspect this UI",
			inputContent: {
				parts: [
					{ type: "text", text: "Inspect this UI" },
					{
						type: "image",
						artifact_id: staged1.artifact_id,
						upload_token: staged1.upload_token,
						detail: "high",
					},
				],
			},
		});
		expect(mixed.queued).toBe(false);
		expect(mixed.turnId).toBeTruthy();
		const mixedAccepted = readAcceptedInputContentSync(db, mixed.itemId);
		expect(mixedAccepted?.parts).toHaveLength(2);
		expect(mixedAccepted?.parts[0]).toEqual({ type: "text", text: "Inspect this UI" });
		expect(mixedAccepted?.parts[1]).toMatchObject({
			type: "image",
			artifact_id: staged1.artifact_id,
			detail: "high",
		});

		const staged2 = await upload(db);
		const imageOnly = submitTeammateDirectMessage({
			db,
			conversationId: teammate.conversation_id,
			clientCommandId: "tm_img_only",
			text: "",
			inputContent: {
				parts: [
					{
						type: "image",
						artifact_id: staged2.artifact_id,
						upload_token: staged2.upload_token,
						detail: "auto",
					},
				],
			},
		});
		expect(imageOnly.queued).toBe(true);
		const imageOnlyAccepted = readAcceptedInputContentSync(db, imageOnly.itemId);
		expect(imageOnlyAccepted?.parts).toHaveLength(1);
		expect(imageOnlyAccepted?.parts[0]).toMatchObject({
			type: "image",
			artifact_id: staged2.artifact_id,
		});
		const page = await readConversationPage(context(db), teammate.conversation_id);
		if (page?.status !== "ok") throw new Error("Expected Conversation page.");
		expect(page.queued_inputs[0]?.item.body).toMatchObject({
			kind: "text",
			parts: [
				expect.objectContaining({
					type: "image",
					artifact_id: staged2.artifact_id,
				}),
			],
		});
	});
});

function aiNode(db: SessionDbHandle) {
	createGraphWithSnapshot(db, {
		graph_id: "graph",
		graph_snapshot_id: "snapshot",
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: { variables: [], teammate_refs: [] },
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "agent",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "a", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "agent" } },
					{ edge_id: "b", kind: "execution", from: { graph_node_id: "agent" }, to: { graph_node_id: "end" } },
				],
			}),
		),
	});
	createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
	markFlowRunRunning(db, "flow");
	createNodeRun(db, {
		node_run_id: "node",
		flow_run_id: "flow",
		graph_node_id: "agent",
		status: "ready",
	});
	startNodeRun(db, "node");
	return createAINodeTurn(db, {
		node_run_id: "node",
		prompt: "Run",
		conversation_id: "ai_conversation",
		input_item_id: "ai_initial",
		turn_id: "ai_turn",
	});
}

function png(width = 1, height = 1): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 6;
	const raw = Buffer.alloc(Math.min(width, 2) * 4 + 1);
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
function chunk(type: string, value: Buffer): Buffer {
	const data = Buffer.concat([Buffer.from(type), value]);
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++)
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	const header = Buffer.alloc(4);
	header.writeUInt32BE(value.length);
	const trailer = Buffer.alloc(4);
	trailer.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
	return Buffer.concat([header, data, trailer]);
}

function jpegPixel(): Buffer {
	const segment = (marker: number, payload: Buffer) => {
		const header = Buffer.alloc(4);
		header[0] = 255;
		header[1] = marker;
		header.writeUInt16BE(payload.length + 2, 2);
		return Buffer.concat([header, payload]);
	};
	const huffman = (kind: number) =>
		Buffer.from([kind, 1, ...Array<number>(15).fill(0), 0]);
	return Buffer.concat([
		Buffer.from([255, 216]),
		segment(219, Buffer.from([0, ...Array<number>(64).fill(1)])),
		segment(192, Buffer.from([8, 0, 1, 0, 1, 1, 1, 17, 0])),
		segment(196, Buffer.concat([huffman(0), huffman(16)])),
		segment(218, Buffer.from([1, 1, 0, 0, 63, 0])),
		Buffer.from([63, 255, 217]),
	]);
}
