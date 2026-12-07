import type { OperationDetailReadDTO } from "../../server";
import {
	GeneratedImagePreview,
	McpImagePreviews,
} from "../operations/pageOperationImage";
import { useOnlineStatus, useReadQuery } from "../data/readQuery";
import { qk } from "../data/queryKeys";

/** Reads the exact persisted tool result even while its tool row is collapsed. */
export function ConversationGeneratedImage(props: {
	sessionId: string;
	operationId: string;
	status?: string;
	toolId?: string;
}) {
	const online = useOnlineStatus();
	const read = useReadQuery(
		qk.operation(props.sessionId, props.operationId),
		({ signal, readClient }) =>
			readClient.operation(props.sessionId, props.operationId, { signal }),
		{
			enabled: online,
			retry: false,
			refetchInterval: (query) =>
				generatedImagePollInterval(
					props.status,
					query.state.data,
					query.state.error,
				),
		},
	);
	const detail = read.displayData;
	if (props.toolId?.startsWith("mcp:")) {
		const mcp =
			detail?.status === "ok" &&
			detail.session_id === props.sessionId &&
			detail.operation.operation_id === props.operationId &&
			detail.view.kind === "tool" &&
			detail.view.tool_id === props.toolId
				? detail.view.mcp
				: undefined;
		return mcp?.images?.length ? (
			<div
				className="conversation-generated-image"
				data-image-operation-id={props.operationId}
			>
				<McpImagePreviews images={mcp.images} toolName={mcp.tool_name} />
			</div>
		) : null;
	}
	const image =
		detail?.status === "ok" &&
		detail.session_id === props.sessionId &&
		detail.operation.operation_id === props.operationId &&
		detail.view.kind === "tool" &&
		detail.view.tool_id === "tool:image.generate"
			? detail.view.image
			: undefined;
	if (image?.content_url)
		return (
			<div
				className="conversation-generated-image"
				data-image-operation-id={props.operationId}
			>
				<GeneratedImagePreview
					url={image.content_url}
					alt={
						image.prompt_preview?.text
							? `Generated image: ${image.prompt_preview.text.slice(0, 300)}`
							: "Generated image"
					}
				/>
			</div>
		);
	if (["starting", "running"].includes(props.status ?? ""))
		return (
			<p className="muted" role="status">
				Generating image…
			</p>
		);
	if (read.isLoading)
		return (
			<p className="muted" role="status">
				Loading image…
			</p>
		);
	if (props.status && props.status !== "success" && props.status !== "finished")
		return null;
	return (
		<div className="inline-detail-state" role="status">
			Image preview is unavailable.
			<button
				type="button"
				className="text-button"
				disabled={!online || read.isFetching}
				onClick={() => void read.refetch()}
			>
				Retry image
			</button>
		</div>
	);
}

/** A finished transcript row may precede the final operation read. */
export function generatedImagePollInterval(
	status: string | undefined,
	detail?: OperationDetailReadDTO,
	error?: unknown,
): number | false {
	if (error) return false;
	const readStatus =
		detail?.status === "ok" ? detail.operation.operation_status : undefined;
	return [status, readStatus].some(
		(value) => value === "starting" || value === "running",
	)
		? 500
		: false;
}
