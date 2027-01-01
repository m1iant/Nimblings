import type { ConversationItemDTO } from "../../server";
import { readableInternalJsonText, readableToolText } from "../components/readableToolValue";
import { MessageContent } from "../components/messageMarkdown";
import { OrderedInputContent } from "./input/orderedInputContent";


export function ConversationItemBody(props: { item: ConversationItemDTO }) {
	const body = props.item.body;
	// Only the runtime's correction template is presentation prose. Authored messages and commands stay literal.
	const correction = props.item.item_kind === "system" && body.kind === "text"
		? body.text.match(/^\[Runtime notice correction, not a user message\]\nCorrection to the earlier runtime notice about your background command [^\n]+\.\nCommand: ([^\n]*)\n(Its end after the stop was confirmed\.|The user confirmed it had ended\.|[^\n]+)\nThis updates the earlier uncertainty about whether the process has ended; it does not change the recorded command result\.$/)
		: null;
	if (correction) return <div className="runtime-notice-correction">
		<p>The command has ended.</p>
		<pre>{correction[1]}</pre>
		<p>{correction[2] === "Its end after the stop was confirmed."
			? "Its end was confirmed after stopping."
			: correction[2]}</p>
		<p>This updates the earlier notice. The recorded result is unchanged.</p>
	</div>;
	if (body.kind === "text" && body.parts) return <OrderedInputContent itemId={props.item.item_id} parts={body.parts} />;
	if (body.kind === "text") return <MessageContent text={props.item.item_kind === "user_input" || props.item.item_kind === "assistant_output" ? body.text : readableToolText(body.text)} />;
	if (body.kind === "json") {
		return <pre className="conversation-json-body">{props.item.item_kind === "user_input" || props.item.item_kind === "assistant_output" ? body.preview : readableInternalJsonText(body.preview)}</pre>;
	}
	return props.item.artifact_refs.length > 0 ? null : (
		<span className="muted">No inline body.</span>
	);
}
