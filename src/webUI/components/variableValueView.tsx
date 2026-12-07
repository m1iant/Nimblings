import { readQueryFn } from "../data/readQueryAttempt";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { readContentText } from "../data/readClient";
import { JsonValueView, parseJsonTreeText } from "./jsonTreeView";
import { qk } from "../data/queryKeys";
import { ValueMarker } from "./readableValueView";

export function VariableValueView(props: {
	sessionId: string;
	graphId: string;
	variableName: string;
	loadFull?: boolean;
	value: {
		flow_run_id: string;
		is_set: boolean;
		value_kind?: string;
		value_preview?: { text: string; truncated: boolean; omitted_chars?: number };
		value_content_url?: string;
	};
}) {
	const url = props.value.value_content_url;
	const [requested, setRequested] = useState(false);
	const loadFull = props.loadFull !== false || requested;
	const content = useQuery({
		queryKey: qk.graphVariableContent(props.sessionId, props.graphId, props.variableName, props.value.flow_run_id),
		queryFn: readQueryFn(({ signal, timeoutMs }) => readContentText(url ?? "", signal, timeoutMs)),
		enabled: props.value.is_set && Boolean(url) && loadFull,
		retry: false,
	});
	if (!props.value.is_set) return <div className="variable-unset"><ValueMarker marker="unset" /></div>;
	const fullText = loadFull && !content.isError ? content.data : undefined;
	const text = fullText ?? props.value.value_preview?.text;
	const complete = fullText !== undefined || (props.value.value_preview !== undefined && !props.value.value_preview.truncated);
	return <div className="variable-value-view">
		{url && loadFull && fullText === undefined && !content.isError ? <p className="muted" role="status">Loading complete value…</p> : null}
		{content.isFetching && fullText !== undefined ? <p className="muted" role="status">Refreshing current value…</p> : null}
		{text !== undefined ? <VariableValueContent text={text} complete={complete} />
			: <p className="muted">Value preview unavailable.</p>}
		{content.isError ? <p className="muted" role="alert">Could not load the complete value. <button type="button" className="text-button" onClick={() => void content.refetch()}>Retry</button></p> : null}
		{!loadFull && !complete && url ? <button type="button" className="text-button" onClick={() => setRequested(true)}>Load complete value</button> : null}
		{!complete ? <p className="muted" role="note">Preview only · {props.value.value_preview?.omitted_chars ?? 0} characters omitted.{!url ? " Full value is unavailable for this view." : ""}</p> : null}
	</div>;
}

export function VariableValueContent(props: { text: string; complete: boolean }) {
	const parsed = props.complete ? parseJsonTreeText(props.text, true) : undefined;
	if (!parsed) return <pre className="code-preview variable-value-preview">{props.text}</pre>;
	return <JsonValueView value={parsed.value} label="Variable JSON value" />;
}
