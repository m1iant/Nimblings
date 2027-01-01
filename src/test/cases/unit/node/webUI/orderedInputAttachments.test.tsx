import { expect, it, vi, afterEach } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import { scheduleUpload } from "../../../../../webUI/files/chunkedUploadTransfer";
import { ProjectConflictActions, AttachmentNotices, dismissSweep } from "../../../../../webUI/conversations/input/attachmentControls";
import { OrderedInputContent, probeDownload, downloadHistoryFile } from "../../../../../webUI/conversations/input/orderedInputContent";
import { OrderedInputEditor } from "../../../../../webUI/conversations/input/orderedInputEditor";
import { DraftInputPreview } from "../../../../../webUI/conversations/input/pendingSendQueue";
import { beginDraftFileUpload, watchDraftUpload, createInputDraftFromParts, draftToConversationInput, inputDraftSummary } from "../../../../../webUI/conversations/input/orderedInputDraft";
import { deserializeComposerDraft, serializeComposerDraft } from "../../../../../webUI/conversations/input/draftStorage";
import { displayPartsSchema } from "../../../../../webUI/conversations/input/conversationQueueClient";

afterEach(() => vi.unstubAllGlobals());
const file = { type: "file" as const, filename: "plan.pdf", mime: "application/pdf", size_bytes: 50 * 1024 ** 2, artifact_id: "a" };
const draft = createInputDraftFromParts([{ type: "file", id: "id", source: "staged", status: "ready", uploaded: {
	...file, upload_token: "upload_a", sha256: "1".repeat(64), session_id: "s", status: "staged", expires_at: new Date(Date.now()+60000).toISOString(),
} }]);

it("keeps file-only drafts through session storage, pending preview and send", () => {
	const restored = deserializeComposerDraft(JSON.stringify(serializeComposerDraft(draft)), { sessionId: "s" })!;
	expect(inputDraftSummary(restored)).toMatchObject({ ready: true, optimisticText: "File attachment" });
	expect(render(<DraftInputPreview draft={restored}/>)).toContain("plan.pdf");
	expect(draftToConversationInput(restored)).toEqual({ parts: [{ type: "file", artifact_id: "a", upload_token: "upload_a" }] });
	const html = render(<OrderedInputEditor placeholder="Message" sessionId="s" value={draft} acceptPageDrop onChange={vi.fn()} onSubmit={vi.fn()} uploadImage={vi.fn()}/>);
	expect(html).toContain("session-file-input");
	expect(html).not.toContain("accept=");
	expect(html).toContain("Upload to project");
	expect(html).toContain("7 days");
});

it("blocks legacy Nimbling attachments while retaining editable text", () => {
	const mixed = createInputDraftFromParts([...draft.parts, { type: "text", id: "text", text: "keep this" }]);
	const restored = deserializeComposerDraft(JSON.stringify(serializeComposerDraft(mixed)), { sessionId: "s" })!;
	expect(inputDraftSummary(restored, undefined, false)).toMatchObject({ ready: false, text: "keep this" });
	expect(() => draftToConversationInput(restored, false)).toThrow("Nimblings cannot receive attachments");
	const html = render(<OrderedInputEditor allowAttachments={false} placeholder="Message" sessionId="s" value={restored} acceptPageDrop onChange={vi.fn()} onSubmit={vi.fn()} uploadImage={vi.fn()}/>);
	expect(html).toContain("keep this");
	expect(html).toContain("Remove images and files");
	expect(html).not.toContain("session-file-input");
	expect(html).not.toContain("Upload to project");
});

it("shows effective TTL at the threshold and remembers only the dismissed sweep", () => {
	const sweep = { swept_at: "2030-01-01T00:00:00Z", deleted_count: 2, freed_bytes: 1024, threshold_bytes: file.size_bytes,
		retention_ms: 70000, workspace_hashes: [], error_count: 0 };
	const storage = new Map<string,string>();
	vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
	const ui = <AttachmentNotices draft={draft} sweep={sweep} policy={{large_file_threshold_bytes:file.size_bytes,large_file_ttl_ms:70000}}/>;
	expect(render(ui)).toContain("70 seconds");
	expect(render(ui)).toContain("1 KiB freed");
	dismissSweep(sweep.swept_at);
	expect(render(ui)).not.toContain("attachment-sweep-banner");
	expect(render(<AttachmentNotices draft={draft} sweep={{...sweep,swept_at:"2030-01-02T00:00:00Z"}}/>)).toContain("attachment-sweep-banner");
});

it("offers downloads only for available content and replaces missing images and files", () => {
	const content_url = "/sessions/s/artifacts/a/content";
	const partsForZip = [{ ...file, content_url }, { ...file, artifact_id:"b", content_url:"/sessions/s/artifacts/b/content" }];
	expect(render(<OrderedInputContent itemId="message" parts={partsForZip}/>)).toContain("/sessions/s/messages/message/attachments.zip");
	expect(render(<OrderedInputContent compact parts={partsForZip}/>)).not.toContain("Download all");
	expect(render(<OrderedInputContent parts={[{...file, content_url}]}/>)).toContain('download="plan.pdf"');
	const parts = displayPartsSchema.parse([{ ...file, content_url, available:false }, { type:"image", filename:"img.png",
		artifact_id:"b", content_url:"/sessions/s/artifacts/b/content", mime:"image/png", size_bytes:3, width:1,height:1,detail:"auto",available:false }]);
	const html = render(<OrderedInputContent parts={parts}/>);
	expect(html.match(/missing-attachment/g)).toHaveLength(2);
	expect(html).toContain("img.png");
	expect(html).toContain("50 MiB");
	expect(html).not.toMatch(/<img|href=/);
});

it("blocks sending while uploading, then commits only the current upload", async () => {
	const fetch = vi.fn().mockResolvedValueOnce(Response.json({ upload_id: "upload_a", offset: 0, chunk_bytes: 3 }))
		.mockResolvedValueOnce(Response.json({ offset: 3 })).mockResolvedValueOnce(Response.json({
			...file, size_bytes: 3, status: "staged", upload_token: "upload_a", sha256: "a".repeat(64),
			session_id: "s", expires_at: new Date(Date.now()+60000).toISOString(),
		}));
	vi.stubGlobal("fetch", fetch);
	const part = beginDraftFileUpload(new File(["pdf"], file.filename), "s");
	const pending = createInputDraftFromParts([part]);
	expect(inputDraftSummary(pending).ready).toBe(false);
	expect(render(<OrderedInputEditor value={pending} sessionId="s" placeholder="Message"
		onChange={vi.fn()} onSubmit={vi.fn()} uploadImage={vi.fn()}/>)).toContain("Cancel file upload");
	const settle = await watchDraftUpload(part)!.settle;
	expect(settle(draft)).toBe(draft);
	expect(draftToConversationInput(settle(pending))).toEqual(draftToConversationInput(draft));
});

it.each([[404,"gone"],[410,"gone"],[500,"retry"],[200,"ready"],[0,"retry"]] as const)("probes history links without fetching a body (%s)",async(status,expected)=>{
	const fetch=vi.fn(async()=>{if (!status) throw new Error("offline");return new Response(null,{status});});
	vi.stubGlobal("fetch",fetch);
	expect(await probeDownload("/content")).toBe(expected);
	expect(fetch).toHaveBeenCalledWith("/content",expect.objectContaining({method:"HEAD",cache:"no-store"}));
});

it("keeps native modifier clicks and deduplicates concurrent probes and downloads", async () => {
	const fetch=vi.fn(async()=>new Response(null));
	const link={click:vi.fn(),remove:vi.fn()};
	vi.stubGlobal("fetch",fetch);
	vi.stubGlobal("document",{body:{append:vi.fn()},createElement:()=>link});
	const lock={current:false}, preventDefault=vi.fn();
	const click=(extra:object={})=>downloadHistoryFile({button:0,altKey:false,ctrlKey:false,metaKey:false,shiftKey:false,preventDefault,...extra},{...file,content_url:"/content"},lock,vi.fn(),vi.fn());
	for(const event of [{button:1},{button:2},{ctrlKey:true},{altKey:true},{shiftKey:true},{metaKey:true}]) await click(event);
	expect(preventDefault).not.toHaveBeenCalled();
	await Promise.all([click(),click()]);
	expect(fetch).toHaveBeenCalledOnce();
	expect(link).toMatchObject({href:"/content",download:file.filename});
	expect(link.click).toHaveBeenCalledOnce();
	expect(link.remove).toHaveBeenCalledOnce();
	expect(lock.current).toBe(false);
});
it("offers auto-rename but disables replacing a directory",()=>{
	const html=render(<ProjectConflictActions conflict={{filename:"docs",kind:"dir",changed:false,choose:vi.fn()}}/>);
	expect(html).toContain("Auto-rename");
	expect(html).toMatch(/disabled="">Replace/);
});
it("renders a queued draft and cancels before sending any requests",async()=>{
	const fetch=vi.fn();vi.stubGlobal("fetch",fetch);
	let release!:()=>void;
	const waiting=new Promise<void>(resolve=>{release=resolve;});
	const jobs=[1,2,3].map(()=>scheduleUpload("session:q",new AbortController().signal,()=>waiting));
	const part=beginDraftFileUpload(new File(["a"],"queued.txt"),"q");
	try {
		expect(render(<OrderedInputEditor value={createInputDraftFromParts([part])} sessionId="q" placeholder="Message"
			onChange={vi.fn()} onSubmit={vi.fn()} uploadImage={vi.fn()}/>)).toContain("Queued");
		if(part.source!=="upload" || part.status!=="uploading") throw new Error("Expected queued draft");
		part.controller.abort();
		expect(await part.request).toMatchObject({ok:false});
		expect(fetch).not.toHaveBeenCalled();
	} finally { release();await Promise.all(jobs); }
});

it("never offers Replace for a project folder colliding with a file", () => {
	const html = render(<ProjectConflictActions conflict={{ folder:true, filename:"docs", kind:"file", version:"v",
		changed:false, choose:vi.fn() }} />);
	expect(html).toContain("Auto-rename");
	expect(html).not.toContain("Replace");
});
