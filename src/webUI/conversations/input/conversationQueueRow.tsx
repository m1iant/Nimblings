import type { ReactNode } from "react";

/** Shared presentation for a locally retained input and a normalized queued command. */
export function ConversationQueueRow(props: {
	position: number;
	commandId?: string;
	children: ReactNode;
	actions: ReactNode;
}) {
	return (
		<li className="managed-queue-item" data-command-id={props.commandId}>
			<div className="queue-input-main">
				<span className="captain-queue-position">{props.position}</span>
				<div className="queue-input-preview">{props.children}</div>
			</div>
			<div className="input-control-actions queue-item-actions">
				{props.actions}
			</div>
		</li>
	);
}
