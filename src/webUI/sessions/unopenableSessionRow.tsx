import { DeleteSessionButton } from "./deleteSessionButton";
import type { SessionListItemDTO } from "../../server";

/**
 * A Session whose database this product cannot open (another schema version): one grey row that cannot be chosen or renamed and
 * says why in the person's words, so the Session does not look lost.
 */
export function UnopenableSessionRow(props: { session: SessionListItemDTO & { unopenable_reason: string } }) {
	const { session } = props;
	return (
		<div className="session-choice-row" data-testid="session-unopenable">
			<div className="session-choice session-choice-unopenable" aria-disabled="true">
				<span className="session-choice-main">
					<span className="session-choice-heading">
						<span className="status-dot muted" />
						<strong>{session.title.trim() || `Session ${session.session_id}`}</strong>
						<span className="state-chip">Cannot open</span>
					</span>
					<span className="session-unopenable-reason" role="note">{session.unopenable_reason}</span>
				</span>
			</div>
			<DeleteSessionButton sessionId={session.session_id} title={session.title.trim() || session.session_id} />
		</div>
	);
}

/** The reason, when a read answered that the Session's database is of another schema version (AppServer's 409 body). */
export function sessionSchemaRejection(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const { code, message } = data as { code?: unknown; message?: unknown };
	return code === "session_schema_rejected" && typeof message === "string" ? message : undefined;
}

/** The page of a Session that cannot be opened: why, and the two ways on (another Session, a new one). */
export function SessionUnopenablePage(props: { sessionId: string; reason: string; onChooseSession: () => void; onCreateSession: () => void }) {
	return (
		<div className="empty-screen" data-testid="session-schema-rejected">
			<h1>Cannot open this session</h1>
			<p>{props.sessionId}</p>
			<p role="note">{props.reason}</p>
			<button type="button" className="text-button" onClick={props.onChooseSession}>Session history</button>
			<button type="button" className="primary-button" onClick={props.onCreateSession}>New conversation</button>
			<DeleteSessionButton sessionId={props.sessionId} />
		</div>
	);
}
