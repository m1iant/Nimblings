import type { ArtifactDetailDTO } from "../../server";
import { RelativeTime } from "../components/relativeTime";
import { ReadOnlyFallback, ReadState } from "../data/pageReadState";
import { useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

export function ArtifactPanel(props: {
	sessionId: string;
	artifactId: string;
	snapshotEventSeq?: number;
}) {
	const artifact = useReadQuery(
		qk.artifact(props.sessionId, props.artifactId, props.snapshotEventSeq),
		({ signal, readClient }) =>
			readClient.artifact(props.sessionId, props.artifactId, {
				signal,
				snapshotEventSeq: props.snapshotEventSeq,
			}),
		{ retry: false },
	);
	const data = artifact.displayData;
	if (data?.status === "not_found") {
		return <div className="empty-panel">Artifact not found.</div>;
	}
	if (data?.status === "invalid_request") {
		return <ArtifactFailure title="Invalid Artifact target" message={data.error.message} />;
	}
	if (data?.status === "stored_fact_error") {
		return <ArtifactFailure title="Artifact detail unavailable" message={data.error.message} />;
	}
	if (data?.status !== "ok") return <ReadOnlyFallback query={artifact} />;
	return (
		<>
			<ReadState query={artifact} label="Artifact" />
			<ArtifactDetail data={data} />
		</>
	);
}

export function ArtifactDetail(props: { data: ArtifactDetailDTO }) {
	const data = props.data;
	return (
		<div className="page-stack artifact-detail-page">
			<header className="page-header">
				<div>
					<div className="eyebrow">
						Artifact{data.view_boundary.kind === "current_latest" ? "" : " · Saved view"}
					</div>
					<h2>{data.artifact_kind}</h2>
					<p className="summary-text">{data.mime} · {data.size_bytes} bytes</p>
				</div>
			</header>
			<section aria-label="Artifact preview">
				<h3>Preview</h3>
				{data.preview.kind === "text" ? (
					<pre className="structured-value">{data.preview.text}</pre>
				) : (
					<p className="muted">Binary content is omitted from the detail page.</p>
				)}
				{data.preview.kind === "text" && data.preview.truncated ? (
					<p className="bounded-notice">Preview is bounded.</p>
				) : null}
				<p className="muted">Integrity: {data.integrity}</p>
				<a href={data.content_url}>Open complete content</a>
			</section>
			<p className="muted">Created <RelativeTime value={data.created_at} /></p>
		</div>
	);
}

function ArtifactFailure(props: { title: string; message: string }) {
	return (
		<div className="page-stack">
			<div className="read-state" role="alert">{props.title}.</div>
			<div className="empty-panel">{props.message}</div>
		</div>
	);
}
