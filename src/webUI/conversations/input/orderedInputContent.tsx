import { ReportAttachmentCard } from "../../sessions/restartReportAttachment";
import { Fragment } from "react";
import type { ConversationInputDisplayPart } from "../../../server";
import { MessageContent } from "../../components/messageMarkdown";
import "../../ordered-input.css";

export function OrderedInputContent(props: {
	parts: readonly ConversationInputDisplayPart[];
	compact?: boolean;
}) {
	return (
		<div
			className={`ordered-input-content${props.compact ? " ordered-input-compact" : ""}`}
		>
			{props.parts.map((part, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: Accepted content is immutable; its ordinal identifies the part.
				<Fragment key={index}>
					{part.type === "restart_report" ? <ReportAttachmentCard openCount={part.members.length} text={part.text} analysisOnly={part.analysis_only} /> : part.type !== "image" ? (
						<MessageContent text={part.text} />
					) : (
						<a
							className="ordered-input-image-link"
							href={part.content_url}
							target="_blank"
							rel="noreferrer"
							aria-label={`Open input image ${index + 1}`}
						>
							<img
								src={part.content_url}
								width={part.width}
								height={part.height}
								alt={`Input attachment ${index + 1}`}
								loading="lazy"
								decoding="async"
							/>
						</a>
					)}
				</Fragment>
			))}
		</div>
	);
}
