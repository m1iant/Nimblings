import { RefreshCw } from "lucide-react";

export function ReadState(props: {
	query: {
		isLoading: boolean;
		isFetching: boolean;
		error: unknown;
		hasLastGoodData?: boolean;
		readUnavailable?: boolean;
		displayData?: unknown;
		refetch: () => void;
	};
	label: string;
	hasLastGoodData?: boolean;
}) {
	if (props.query.isLoading)
		return <div className="read-state">Loading {props.label}</div>;
	if (
		(props.query.error || props.query.readUnavailable) &&
		(props.hasLastGoodData ?? props.query.hasLastGoodData)
	) {
		return (
			<div className="read-state inline">
				<span>Reload failed; showing last available data.</span>
				<button
					type="button"
					className="text-button"
					onClick={() => props.query.refetch()}
				>
					<RefreshCw size={14} /> Reload data
				</button>
			</div>
		);
	}
	if (props.query.error || props.query.readUnavailable) {
		return (
			<div className="read-state">
				<span>Data unavailable.</span>
				<button
					type="button"
					className="text-button"
					onClick={() => props.query.refetch()}
				>
					<RefreshCw size={14} /> Reload data
				</button>
			</div>
		);
	}
	if (!props.query.displayData && props.query.isFetching) {
		return <div className="read-state subtle">Refreshing</div>;
	}
	return null;
}

function ReadOnlyFallback(props: {
	query: Parameters<typeof ReadState>[0]["query"];
}) {
	const pending = props.query.isLoading || (!props.query.displayData && props.query.isFetching);
	return (
		<div className="page-stack">
			<ReadState query={props.query} label="Page" />
			{pending ? null : <div className="empty-panel">This page is not available.</div>}
		</div>
	);
}

export { ReadOnlyFallback };
