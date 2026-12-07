import { DetailSection } from "./operationDetailParts";
import type { OperationDetailView } from "../../server";
import { useState } from "react";
import { Detail } from "../components/detailItem";

type ImageToolDetail = NonNullable<
	Extract<OperationDetailView, { kind: "tool" }>["image"]
>;
type McpToolDetail = NonNullable<
	Extract<OperationDetailView, { kind: "tool" }>["mcp"]
>;

/** Images are admitted by AppServer against the owning persisted MCP result. */
export function McpImagePreviews(props: {
	images: McpToolDetail["images"];
	toolName?: string;
}) {
	return props.images?.map((image) => (
		<GeneratedImagePreview
			key={`${image.artifact_id}:${image.content_ordinal}`}
			url={image.content_url}
			alt={`${props.toolName ?? "MCP tool"} image ${image.content_ordinal + 1}`}
		/>
	));
}

/** The URL is supplied by the admitted AppServer artifact route. */
export function GeneratedImagePreview(props: { url: string; alt?: string }) {
	const [failedUrl, setFailedUrl] = useState<string>();
	return (
		<div className="generated-image-media">
			<a
				className="generated-image-link"
				href={props.url}
				target="_blank"
				rel="noreferrer"
				aria-label="Open image"
			>
				<img
					className="generated-image-preview"
					src={props.url}
					alt={props.alt ?? "Generated image"}
					onError={() => setFailedUrl(props.url)}
				/>
			</a>
			{failedUrl === props.url ? (
				<p className="muted" role="status">
					Image preview could not load.{" "}
					<a href={props.url} target="_blank" rel="noreferrer">
						Open image
					</a>
				</p>
			) : null}
		</div>
	);
}

/** Pixel size, format and bytes of an image snapshot, for example "1280 × 720 · PNG · 245 KB". */
export function imageSizeText(image: Pick<ImageToolDetail, "width" | "height" | "mime" | "size_bytes">): string {
	return [
		image.width && image.height ? `${image.width} × ${image.height}` : undefined,
		image.mime ? IMAGE_FORMAT_NAMES[image.mime] ?? image.mime : undefined,
		image.size_bytes !== undefined ? formatImageBytes(image.size_bytes) : undefined,
	].filter(Boolean).join(" · ");
}

const IMAGE_FORMAT_NAMES: Record<string, string> = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP" };

function formatImageBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The image a tool:image.read call stored for itself, whole and uncropped. */
function ReadImageSnapshot(props: { image: ImageToolDetail; size: "inline" | "detail" }) {
	const image = props.image;
	if (!image.content_url) return <p className="muted">The image this call read is unavailable.</p>;
	return (
		<figure className={`read-image-snapshot ${props.size}`}>
			<GeneratedImagePreview url={image.content_url} alt={image.path ? `Image read from ${image.path}` : "Image read by this call"} />
			<figcaption className="muted">{imageSizeText(image)}</figcaption>
		</figure>
	);
}

export function ImageDetail(props: {
	image: ImageToolDetail;
	error?: string;
}) {
	const image = props.image;
	if (image.image_detail_kind === "read")
		return (
			<div className="operation-detail-sections image-operation-detail">
				{image.path ? <p className="read-image-path"><code>{image.path}</code></p> : null}
				{image.content_url || !props.error ? <ReadImageSnapshot image={image} size="detail" /> : null}
				{props.error ? (
					<DetailSection title="Diagnostics" tone="danger">
						<p>{props.error}</p>
					</DetailSection>
				) : null}
			</div>
		);
	return (
		<div className="operation-detail-sections image-operation-detail">
			<DetailSection title="Input">
				<p>{image.prompt_preview?.text ?? "Image prompt unavailable."}</p>
				<div className="detail-grid compact">
					<Detail label="Mode" value={image.mode} />
					<Detail label="Model" value={image.model} />
					<Detail label="References" value={image.reference_count} />
				</div>
			</DetailSection>
			<DetailSection title="Result">
				{image.content_url ? (
					<a
						className="generated-image-link"
						href={image.content_url}
						target="_blank"
						rel="noreferrer"
					>
						<img
							className="generated-image-preview"
							src={image.content_url}
							alt={imageAlt(image.prompt_preview?.text)}
						/>
					</a>
				) : (
					<p className="muted">Generated image content is unavailable.</p>
				)}
				<div className="detail-grid compact">
					<Detail label="Format" value={image.mime} />
					<Detail label="Size" value={image.size_bytes} />
				</div>
			</DetailSection>
			{props.error ? (
				<DetailSection title="Diagnostics" tone="danger">
					<p>{props.error}</p>
				</DetailSection>
			) : null}
		</div>
	);
}

export function ImageDropdown(props: {
	image: ImageToolDetail;
	error?: string;
	showPreview?: boolean;
}) {
	if (props.image.image_detail_kind === "read")
		return (
			<div className="inline-operation-body image-inline-detail">
				{props.image.content_url || !props.error ? <ReadImageSnapshot image={props.image} size="inline" /> : null}
				{props.error ? <p className="inline-operation-error">{props.error}</p> : null}
			</div>
		);
	return (
		<div className="inline-operation-body image-inline-detail">
			{props.showPreview === false ? null : props.image.content_url ? (
				<GeneratedImagePreview
					url={props.image.content_url}
					alt={imageAlt(props.image.prompt_preview?.text)}
				/>
			) : (
				<p className="muted">Generated image content is unavailable.</p>
			)}
			<div className="detail-grid compact">
				<Detail label="Mode" value={props.image.mode} />
				<Detail label="Model" value={props.image.model} />
				<Detail label="References" value={props.image.reference_count} />
			</div>
			{props.error ? (
				<p className="inline-operation-error">{props.error}</p>
			) : null}
		</div>
	);
}

function imageAlt(prompt?: string): string {
	return prompt
		? `Generated image: ${prompt.slice(0, 300)}`
		: "Generated image";
}
