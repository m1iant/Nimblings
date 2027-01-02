import { ReportAttachmentCard } from "../../sessions/restartReportAttachment";
import { FileCard } from "./attachmentControls";
import { Fragment, useRef, useState } from "react";
import type { ConversationInputDisplayPart } from "../../../server";
import { shouldOpenFileFullscreen } from "../../components/markdownWorkspaceFileReferences";
import { MessageContent } from "../../components/messageMarkdown";
import { attachmentHref, parseAttachmentUrl } from "../../files/sessionAttachmentClient";
import "../../ordered-input.css";

export function OrderedInputContent(props: { parts: readonly ConversationInputDisplayPart[]; compact?: boolean; itemId?: string }) {
	const attachments = props.parts.filter(p => p.type === "file" || p.type === "image");
	const session = attachments[0]?.content_url.match(/^\/sessions\/([^/]+)\/artifacts\//)?.[1];
	return (
		<div className={`ordered-input-content${props.compact ? " ordered-input-compact" : ""}`}>
			{props.itemId && session && attachments.length > 1 &&
				<a className="text-button" download="attachments.zip"
					href={`/sessions/${session}/messages/${encodeURIComponent(props.itemId)}/attachments.zip`}>Download all (.zip)</a>}
			{props.parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: Accepted content is immutable; its ordinal identifies the part.
				<Fragment key={index}>
					{part.type === "restart_report" ? (
						<ReportAttachmentCard openCount={part.members.length} text={part.text} analysisOnly={part.analysis_only} />
					) : part.type === "text" ? (
						<MessageContent text={part.text} />
					) : (
						<HistoryAttachment key={part.artifact_id} part={part} index={index} />
					)}
				</Fragment>
			))}
		</div>
	);
}

function HistoryAttachment({
	part,
	index,
}: {
	part: Extract<ConversationInputDisplayPart, { type: "image" | "file" }>;
	index: number;
}) {
	const [broken, setBroken] = useState(false);
	const probing = useRef(false);
	const [retry, setRetry] = useState(false);
	const missing = broken || part.available === false;
	const target = parseAttachmentUrl(part.content_url);
	const fullscreen =
		part.type === "file" &&
		Boolean(
			(part.filename && shouldOpenFileFullscreen(part.filename)) ||
			part.mime === "application/pdf" ||
			part.mime === "text/html",
		);
	const openInFilesHref = target
		? attachmentHref(target.sessionId, target.artifactId, { fullscreen })
		: undefined;
	if (part.type === "file" || missing)
		return (
			<FileCard
				name={part.filename ?? "Image"}
				mime={part.mime}
				bytes={part.size_bytes}
				href={part.content_url}
				openInFilesHref={openInFilesHref}
				missing={missing}
				deleted={part.unavailable_reason === "deleted"}
				onDownload={(event) => downloadHistoryFile(event, part, probing, setBroken, setRetry)}
			>
				{retry && <small role="status">Download unavailable. Click to retry.</small>}
			</FileCard>
		);
	return (
		<a
			className="ordered-input-image-link"
			href={openInFilesHref ?? part.content_url}
			target={openInFilesHref ? undefined : "_blank"}
			rel={openInFilesHref ? undefined : "noreferrer"}
			title={openInFilesHref ? `Open ${part.filename ?? "image"} in Files` : part.filename}
			aria-label={`Open input image ${index + 1}`}
		>
			<img
				src={part.content_url}
				width={part.width}
				height={part.height}
				onError={() => setBroken(true)}
				alt={`Input attachment ${index + 1}`}
				loading="lazy"
				decoding="async"
			/>
		</a>
	);
}

export async function probeDownload(href: string) {
	try {
		const { status } = await fetch(href, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(5000) });
		return status === 200 ? "ready" : status === 404 || status === 410 ? "gone" : "retry";
	} catch {
		return "retry";
	}
}

export async function downloadHistoryFile(
	event: Pick<React.MouseEvent<HTMLAnchorElement>, "button" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "preventDefault">,
	part: { content_url: string; filename?: string },
	probing: { current: boolean },
	setBroken: (broken: boolean) => void,
	setRetry: (retry: boolean) => void,
) {
	if (event.button !== 0 || event.altKey || event.metaKey || event.shiftKey || event.ctrlKey) return;
	event.preventDefault();
	if (probing.current) return;
	probing.current = true;
	setRetry(false);
	try {
		const status = await probeDownload(part.content_url);
		if (status === "gone") return setBroken(true);
		if (status === "retry") return setRetry(true);
		const link = document.createElement("a");
		link.href = part.content_url;
		link.download = part.filename ?? "";
		document.body.append(link);
		try {
			link.click();
		} finally {
			link.remove();
		}
	} finally {
		probing.current = false;
	}
}
