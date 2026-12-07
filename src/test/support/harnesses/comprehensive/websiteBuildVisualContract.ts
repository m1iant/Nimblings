const KIB = 1024;
const MIB = 1024 * KIB;
const MAX_ELEMENTS_V1 = 2_000;
const MAX_SENSITIVE_VISIBLE_FIELDS_V1 = 1 + 2 * MAX_ELEMENTS_V1;
const MAX_SENSITIVE_CLASSIFICATIONS_V1 = 2;
const MAX_REDACTIONS_V1 =
	MAX_SENSITIVE_VISIBLE_FIELDS_V1 * MAX_SENSITIVE_CLASSIFICATIONS_V1;
const MAX_ORDINARY_FINDINGS_V1 = 4_096;
const MAX_FINDINGS_V1 = MAX_ORDINARY_FINDINGS_V1 + MAX_REDACTIONS_V1;

export const WEBSITE_VISUAL_CONTRACT_LIMITS_V1 = Object.freeze({
	totalSerializedBytes: MIB,
	identifierBytes: 128,
	textBytes: 16 * KIB,
	elements: MAX_ELEMENTS_V1,
	bounds: 2_000,
	regions: 128,
	contentRequirements: 256,
	allowedHorizontalOverflowRegionIds: 128,
	screenshotBytes: 50 * MIB,
	dimension: 100_000,
	coordinate: 1_000_000,
	inputNestingDepth: 64,
	errorPathBytes: 192,
	sensitiveVisibleFields: MAX_SENSITIVE_VISIBLE_FIELDS_V1,
	sensitiveClassifications: MAX_SENSITIVE_CLASSIFICATIONS_V1,
	ordinaryFindings: MAX_ORDINARY_FINDINGS_V1,
	findings: MAX_FINDINGS_V1,
	redactions: MAX_REDACTIONS_V1,
});

const GEOMETRY_TOLERANCE = 1;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]+$/;
const LOWERCASE_TOKEN_PATTERN = /^[a-z][a-z0-9:_-]*$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SCREENSHOT_PATH_PATTERN =
	/^screenshots\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.png$/;
const UTC_TIMESTAMP_PATTERN =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export type WebsiteVisualContractErrorCode =
	| "INVALID_SHAPE"
	| "LIMIT_EXCEEDED"
	| "UNSAFE_ARTIFACT_PATH"
	| "DUPLICATE_ID"
	| "CROSS_REFERENCE_MISMATCH"
	| "INVALID_METRICS";

export type CaptureIdentityV1 = Readonly<{
	capture_id: string;
	action_id: string;
	viewport_id: string;
}>;

export type NormalizedDomElementV1 = Readonly<{
	element_id: string;
	parent_element_id: string | null;
	tag_name: string;
	role: string | null;
	accessible_name: string;
	text: string;
	critical: boolean;
	required_in_viewport: boolean;
	visibility: "visible" | "hidden";
	bounds_id: string | null;
	region_id: string | null;
}>;

export type NormalizedDomSnapshotV1 = Readonly<{
	snapshot_id: string;
	capture_id: string;
	action_id: string;
	viewport_id: string;
	document: Readonly<{ title: string; lang: string }>;
	elements: readonly NormalizedDomElementV1[];
}>;

export type NormalizedScreenshotMetadataV1 = Readonly<{
	screenshot_id: string;
	capture_id: string;
	dom_snapshot_id: string;
	metrics_snapshot_id: string;
	artifact: Readonly<{
		relative_path: string;
		sha256: string;
		byte_count: number;
		viewport: Readonly<{ width: number; height: number }>;
		action_id: string;
		captured_at: string;
	}>;
}>;

export type NormalizedBoundsV1 = Readonly<{
	bounds_id: string;
	element_id: string;
	x: number;
	y: number;
	width: number;
	height: number;
}>;

export type NormalizedRegionV1 = Readonly<{
	region_id: string;
	element_id: string;
	bounds_id: string;
	client_width: number;
	client_height: number;
	scroll_width: number;
	scroll_height: number;
	scroll_left: number;
	scroll_top: number;
	overflow_x: "visible" | "hidden" | "auto" | "scroll";
	overflow_y: "visible" | "hidden" | "auto" | "scroll";
}>;

export type NormalizedLayoutMetricsV1 = Readonly<{
	snapshot_id: string;
	capture_id: string;
	action_id: string;
	viewport_id: string;
	dom_snapshot_id: string;
	viewport: Readonly<{ width: number; height: number }>;
	page: Readonly<{
		scroll_left: number;
		scroll_top: number;
		client_width: number;
		client_height: number;
		scroll_width: number;
		scroll_height: number;
	}>;
	bounds: readonly NormalizedBoundsV1[];
	regions: readonly NormalizedRegionV1[];
}>;

export type ContentRequirementV1 = Readonly<{
	requirement_id: string;
	target_element_id: string;
	required_tag: string | null;
	required_role: string | null;
	required_text: string | null;
	require_accessible_name: boolean;
	critical: boolean;
}>;

export type WebsiteVisualEvidenceV1 = Readonly<{
	schema_version: 1;
	capture: CaptureIdentityV1;
	dom: NormalizedDomSnapshotV1;
	screenshot: NormalizedScreenshotMetadataV1;
	metrics: NormalizedLayoutMetricsV1;
	content_requirements: readonly ContentRequirementV1[];
	allowed_horizontal_overflow_region_ids: readonly string[];
}>;

export type WebsiteVisualFindingCode =
	| "ELEMENT_OVERLAP"
	| "ELEMENT_CLIPPED"
	| "PAGE_HORIZONTAL_OVERFLOW"
	| "REGION_HORIZONTAL_OVERFLOW"
	| "REGION_CLIPPED_CONTENT"
	| "CONTENT_REQUIREMENT_MISSING"
	| "BEHAVIORAL_CONTENT_INVALID"
	| "SENSITIVE_CONTENT_REDACTED";

export type WebsiteVisualFindingV1 = Readonly<{
	finding_id: string;
	code: WebsiteVisualFindingCode;
	element_ids: readonly string[];
	bounds_ids: readonly string[];
	region_id: string | null;
	requirement_id: string | null;
	redaction_id: string | null;
}>;

export type WebsiteVisualRedactionV1 = Readonly<{
	redaction_id: string;
	classification: "canary" | "credential";
	field_path: string;
	replacement: "[REDACTED]";
	match_count: number;
}>;

export type WebsiteVisualValidatorReportV1 = Readonly<{
	schema_version: 1;
	evidence_scope: "normalized_static_contract";
	browser_acceptance: "not_evaluated";
	status: "no_static_findings" | "findings";
	capture_id: string;
	dom_snapshot_id: string;
	metrics_snapshot_id: string;
	screenshot_id: string;
	finding_count: number;
	redaction_count: number;
	findings: readonly WebsiteVisualFindingV1[];
	redactions: readonly WebsiteVisualRedactionV1[];
}>;

export class WebsiteVisualContractError extends Error {
	readonly code: WebsiteVisualContractErrorCode;
	readonly path: string;

	constructor(code: WebsiteVisualContractErrorCode, path: string) {
		const boundedPath = boundErrorPath(path);
		super(`${code} at ${boundedPath}`);
		this.name = "WebsiteVisualContractError";
		this.code = code;
		this.path = boundedPath;
	}
}

type JsonObject = Record<string, unknown>;

function boundErrorPath(path: string): string {
	const normalized = path.length === 0 ? "/" : path;
	const limit = WEBSITE_VISUAL_CONTRACT_LIMITS_V1.errorPathBytes;
	if (Buffer.byteLength(normalized, "utf8") <= limit) return normalized;

	const suffix = "/<truncated>";
	const prefixLimit = limit - Buffer.byteLength(suffix, "utf8");
	let end = Math.min(normalized.length, prefixLimit);
	while (
		end > 0 &&
		Buffer.byteLength(normalized.slice(0, end), "utf8") > prefixLimit
	) {
		end -= 1;
	}
	return `${normalized.slice(0, end)}${suffix}`;
}

function fail(code: WebsiteVisualContractErrorCode, path: string): never {
	throw new WebsiteVisualContractError(code, path);
}

function utf8Bytes(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

function inspectJsonTree(
	value: unknown,
	path: string,
	seen: WeakSet<object>,
	depth: number,
): number {
	if (depth > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.inputNestingDepth) {
		return fail("INVALID_SHAPE", path);
	}
	if (value === null || typeof value === "boolean") {
		return value === null ? 4 : value ? 4 : 5;
	}
	if (typeof value === "string") {
		if (
			utf8Bytes(value) > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes
		) {
			return fail("LIMIT_EXCEEDED", path);
		}
		return utf8Bytes(JSON.stringify(value));
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? utf8Bytes(JSON.stringify(value)) : 4;
	}
	if (typeof value !== "object") {
		return fail("INVALID_SHAPE", path);
	}
	if (seen.has(value)) {
		return fail("INVALID_SHAPE", path);
	}
	seen.add(value);

	let byteCount = 2;
	if (Array.isArray(value)) {
		if (value.length > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.elements) {
			return fail("LIMIT_EXCEEDED", path);
		}
		const ownKeys = Reflect.ownKeys(value);
		const allowedKeys = new Set<string>(["length"]);
		for (let index = 0; index < value.length; index += 1) {
			allowedKeys.add(String(index));
		}
		if (
			ownKeys.some((key) => typeof key === "symbol" || !allowedKeys.has(key))
		) {
			return fail("INVALID_SHAPE", `${path}/<member>`);
		}
		for (let index = 0; index < value.length; index += 1) {
			if (!Object.hasOwn(value, index)) {
				return fail("INVALID_SHAPE", `${path}/${index}`);
			}
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
				return fail("INVALID_SHAPE", `${path}/${index}`);
			}
			if (index > 0) byteCount += 1;
			byteCount += inspectJsonTree(
				value[index],
				`${path}/${index}`,
				seen,
				depth + 1,
			);
			if (byteCount > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes) {
				return fail("LIMIT_EXCEEDED", "/");
			}
		}
		return byteCount;
	}

	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		return fail("INVALID_SHAPE", path);
	}
	const keys = Reflect.ownKeys(value);
	if (keys.some((key) => typeof key === "symbol")) {
		return fail("INVALID_SHAPE", `${path}/<member>`);
	}
	const stringKeys = keys as string[];
	for (let index = 0; index < stringKeys.length; index += 1) {
		const key = stringKeys[index];
		if (
			utf8Bytes(key) > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes
		) {
			return fail("LIMIT_EXCEEDED", `${path}/<member>`);
		}
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			return fail("INVALID_SHAPE", `${path}/<member>`);
		}
		if (index > 0) byteCount += 1;
		byteCount += utf8Bytes(JSON.stringify(key)) + 1;
		byteCount += inspectJsonTree(
			descriptor.value,
			`${path}/<member>`,
			seen,
			depth + 1,
		);
		if (byteCount > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes) {
			return fail("LIMIT_EXCEEDED", "/");
		}
	}
	return byteCount;
}

function objectAt(
	value: unknown,
	path: string,
	expectedKeys: readonly string[],
): JsonObject {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return fail("INVALID_SHAPE", path);
	}
	const object = value as JsonObject;
	const actualKeys = Object.keys(object);
	if (actualKeys.length !== expectedKeys.length) {
		const missing = expectedKeys.find((key) => !Object.hasOwn(object, key));
		return fail(
			"INVALID_SHAPE",
			missing ? `${path}/${missing}` : `${path}/<unknown>`,
		);
	}
	for (const key of actualKeys) {
		if (!expectedKeys.includes(key)) {
			return fail("INVALID_SHAPE", `${path}/<unknown>`);
		}
	}
	return object;
}

function arrayAt(value: unknown, path: string, max: number): unknown[] {
	if (!Array.isArray(value)) return fail("INVALID_SHAPE", path);
	if (value.length > max) return fail("LIMIT_EXCEEDED", path);
	return value;
}

function literalAt<T extends string | number>(
	value: unknown,
	path: string,
	expected: T,
): T {
	if (value !== expected) return fail("INVALID_SHAPE", path);
	return expected;
}

function stringAt(value: unknown, path: string): string {
	if (typeof value !== "string") return fail("INVALID_SHAPE", path);
	return value;
}

function boundedTextAt(value: unknown, path: string): string {
	const text = stringAt(value, path);
	if (utf8Bytes(text) > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.textBytes) {
		return fail("LIMIT_EXCEEDED", path);
	}
	return text;
}

function identifierAt(value: unknown, path: string): string {
	const identifier = stringAt(value, path);
	if (
		utf8Bytes(identifier) > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.identifierBytes
	) {
		return fail("LIMIT_EXCEEDED", path);
	}
	if (!IDENTIFIER_PATTERN.test(identifier)) return fail("INVALID_SHAPE", path);
	return identifier;
}

function nullableIdentifierAt(value: unknown, path: string): string | null {
	return value === null ? null : identifierAt(value, path);
}

function booleanAt(value: unknown, path: string): boolean {
	if (typeof value !== "boolean") return fail("INVALID_SHAPE", path);
	return value;
}

function enumAt<const T extends readonly string[]>(
	value: unknown,
	path: string,
	values: T,
): T[number] {
	if (typeof value !== "string" || !values.includes(value)) {
		return fail("INVALID_SHAPE", path);
	}
	return value as T[number];
}

function dimensionAt(value: unknown, path: string): number {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		!Number.isInteger(value) ||
		value <= 0
	) {
		return fail("INVALID_METRICS", path);
	}
	if (value > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.dimension) {
		return fail("LIMIT_EXCEEDED", path);
	}
	return value;
}

function coordinateAt(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return fail("INVALID_METRICS", path);
	}
	if (value > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.coordinate) {
		return fail("LIMIT_EXCEEDED", path);
	}
	return value;
}

function byteCountAt(value: unknown, path: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		return fail("INVALID_SHAPE", path);
	}
	if (value > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.screenshotBytes) {
		return fail("LIMIT_EXCEEDED", path);
	}
	return value;
}

function viewportAt(
	value: unknown,
	path: string,
): { width: number; height: number } {
	const object = objectAt(value, path, ["width", "height"]);
	return {
		width: dimensionAt(object.width, `${path}/width`),
		height: dimensionAt(object.height, `${path}/height`),
	};
}

function ensureScrollGeometry(
	geometry: {
		client_width: number;
		client_height: number;
		scroll_width: number;
		scroll_height: number;
		scroll_left: number;
		scroll_top: number;
	},
	path: string,
): void {
	if (
		geometry.scroll_width < geometry.client_width ||
		geometry.scroll_height < geometry.client_height ||
		geometry.scroll_left > geometry.scroll_width - geometry.client_width ||
		geometry.scroll_top > geometry.scroll_height - geometry.client_height
	) {
		fail("INVALID_METRICS", path);
	}
}

function parseCapture(value: unknown): CaptureIdentityV1 {
	const path = "/capture";
	const object = objectAt(value, path, [
		"capture_id",
		"action_id",
		"viewport_id",
	]);
	return {
		capture_id: identifierAt(object.capture_id, `${path}/capture_id`),
		action_id: identifierAt(object.action_id, `${path}/action_id`),
		viewport_id: identifierAt(object.viewport_id, `${path}/viewport_id`),
	};
}

function parseElement(value: unknown, index: number): NormalizedDomElementV1 {
	const path = `/dom/elements/${index}`;
	const object = objectAt(value, path, [
		"element_id",
		"parent_element_id",
		"tag_name",
		"role",
		"accessible_name",
		"text",
		"critical",
		"required_in_viewport",
		"visibility",
		"bounds_id",
		"region_id",
	]);
	const tagName = stringAt(object.tag_name, `${path}/tag_name`);
	if (!LOWERCASE_TOKEN_PATTERN.test(tagName)) {
		return fail("INVALID_SHAPE", `${path}/tag_name`);
	}
	const role =
		object.role === null ? null : stringAt(object.role, `${path}/role`);
	if (role !== null && !LOWERCASE_TOKEN_PATTERN.test(role)) {
		return fail("INVALID_SHAPE", `${path}/role`);
	}
	return {
		element_id: identifierAt(object.element_id, `${path}/element_id`),
		parent_element_id: nullableIdentifierAt(
			object.parent_element_id,
			`${path}/parent_element_id`,
		),
		tag_name: tagName,
		role,
		accessible_name: boundedTextAt(
			object.accessible_name,
			`${path}/accessible_name`,
		),
		text: boundedTextAt(object.text, `${path}/text`),
		critical: booleanAt(object.critical, `${path}/critical`),
		required_in_viewport: booleanAt(
			object.required_in_viewport,
			`${path}/required_in_viewport`,
		),
		visibility: enumAt(object.visibility, `${path}/visibility`, [
			"visible",
			"hidden",
		] as const),
		bounds_id: nullableIdentifierAt(object.bounds_id, `${path}/bounds_id`),
		region_id: nullableIdentifierAt(object.region_id, `${path}/region_id`),
	};
}

function parseDom(value: unknown): NormalizedDomSnapshotV1 {
	const path = "/dom";
	const object = objectAt(value, path, [
		"snapshot_id",
		"capture_id",
		"action_id",
		"viewport_id",
		"document",
		"elements",
	]);
	const documentObject = objectAt(object.document, `${path}/document`, [
		"title",
		"lang",
	]);
	const elements = arrayAt(
		object.elements,
		`${path}/elements`,
		WEBSITE_VISUAL_CONTRACT_LIMITS_V1.elements,
	).map(parseElement);
	return {
		snapshot_id: identifierAt(object.snapshot_id, `${path}/snapshot_id`),
		capture_id: identifierAt(object.capture_id, `${path}/capture_id`),
		action_id: identifierAt(object.action_id, `${path}/action_id`),
		viewport_id: identifierAt(object.viewport_id, `${path}/viewport_id`),
		document: {
			title: boundedTextAt(documentObject.title, `${path}/document/title`),
			lang: boundedTextAt(documentObject.lang, `${path}/document/lang`),
		},
		elements,
	};
}

function parseScreenshot(value: unknown): NormalizedScreenshotMetadataV1 {
	const path = "/screenshot";
	const object = objectAt(value, path, [
		"screenshot_id",
		"capture_id",
		"dom_snapshot_id",
		"metrics_snapshot_id",
		"artifact",
	]);
	const artifactPath = `${path}/artifact`;
	const artifact = objectAt(object.artifact, artifactPath, [
		"relative_path",
		"sha256",
		"byte_count",
		"viewport",
		"action_id",
		"captured_at",
	]);
	const relativePath = stringAt(
		artifact.relative_path,
		`${artifactPath}/relative_path`,
	);
	if (!SCREENSHOT_PATH_PATTERN.test(relativePath)) {
		return fail("UNSAFE_ARTIFACT_PATH", `${artifactPath}/relative_path`);
	}
	const sha256 = stringAt(artifact.sha256, `${artifactPath}/sha256`);
	if (!SHA256_PATTERN.test(sha256)) {
		return fail("INVALID_SHAPE", `${artifactPath}/sha256`);
	}
	const capturedAt = stringAt(
		artifact.captured_at,
		`${artifactPath}/captured_at`,
	);
	const parsedTime = Date.parse(capturedAt);
	const normalizedTime = capturedAt.includes(".")
		? capturedAt
		: capturedAt.replace(/Z$/, ".000Z");
	if (
		!UTC_TIMESTAMP_PATTERN.test(capturedAt) ||
		!Number.isFinite(parsedTime) ||
		new Date(parsedTime).toISOString() !== normalizedTime
	) {
		return fail("INVALID_SHAPE", `${artifactPath}/captured_at`);
	}
	return {
		screenshot_id: identifierAt(object.screenshot_id, `${path}/screenshot_id`),
		capture_id: identifierAt(object.capture_id, `${path}/capture_id`),
		dom_snapshot_id: identifierAt(
			object.dom_snapshot_id,
			`${path}/dom_snapshot_id`,
		),
		metrics_snapshot_id: identifierAt(
			object.metrics_snapshot_id,
			`${path}/metrics_snapshot_id`,
		),
		artifact: {
			relative_path: relativePath,
			sha256,
			byte_count: byteCountAt(
				artifact.byte_count,
				`${artifactPath}/byte_count`,
			),
			viewport: viewportAt(artifact.viewport, `${artifactPath}/viewport`),
			action_id: identifierAt(artifact.action_id, `${artifactPath}/action_id`),
			captured_at: capturedAt,
		},
	};
}

function parsePage(value: unknown): NormalizedLayoutMetricsV1["page"] {
	const path = "/metrics/page";
	const object = objectAt(value, path, [
		"scroll_left",
		"scroll_top",
		"client_width",
		"client_height",
		"scroll_width",
		"scroll_height",
	]);
	const page = {
		scroll_left: coordinateAt(object.scroll_left, `${path}/scroll_left`),
		scroll_top: coordinateAt(object.scroll_top, `${path}/scroll_top`),
		client_width: dimensionAt(object.client_width, `${path}/client_width`),
		client_height: dimensionAt(object.client_height, `${path}/client_height`),
		scroll_width: dimensionAt(object.scroll_width, `${path}/scroll_width`),
		scroll_height: dimensionAt(object.scroll_height, `${path}/scroll_height`),
	};
	ensureScrollGeometry(page, path);
	return page;
}

function parseBounds(value: unknown, index: number): NormalizedBoundsV1 {
	const path = `/metrics/bounds/${index}`;
	const object = objectAt(value, path, [
		"bounds_id",
		"element_id",
		"x",
		"y",
		"width",
		"height",
	]);
	const width = coordinateAt(object.width, `${path}/width`);
	const height = coordinateAt(object.height, `${path}/height`);
	if (width === 0) fail("INVALID_METRICS", `${path}/width`);
	if (height === 0) fail("INVALID_METRICS", `${path}/height`);
	return {
		bounds_id: identifierAt(object.bounds_id, `${path}/bounds_id`),
		element_id: identifierAt(object.element_id, `${path}/element_id`),
		x: coordinateAt(object.x, `${path}/x`),
		y: coordinateAt(object.y, `${path}/y`),
		width,
		height,
	};
}

function parseRegion(value: unknown, index: number): NormalizedRegionV1 {
	const path = `/metrics/regions/${index}`;
	const object = objectAt(value, path, [
		"region_id",
		"element_id",
		"bounds_id",
		"client_width",
		"client_height",
		"scroll_width",
		"scroll_height",
		"scroll_left",
		"scroll_top",
		"overflow_x",
		"overflow_y",
	]);
	const region = {
		region_id: identifierAt(object.region_id, `${path}/region_id`),
		element_id: identifierAt(object.element_id, `${path}/element_id`),
		bounds_id: identifierAt(object.bounds_id, `${path}/bounds_id`),
		client_width: dimensionAt(object.client_width, `${path}/client_width`),
		client_height: dimensionAt(object.client_height, `${path}/client_height`),
		scroll_width: dimensionAt(object.scroll_width, `${path}/scroll_width`),
		scroll_height: dimensionAt(object.scroll_height, `${path}/scroll_height`),
		scroll_left: coordinateAt(object.scroll_left, `${path}/scroll_left`),
		scroll_top: coordinateAt(object.scroll_top, `${path}/scroll_top`),
		overflow_x: enumAt(object.overflow_x, `${path}/overflow_x`, [
			"visible",
			"hidden",
			"auto",
			"scroll",
		] as const),
		overflow_y: enumAt(object.overflow_y, `${path}/overflow_y`, [
			"visible",
			"hidden",
			"auto",
			"scroll",
		] as const),
	};
	ensureScrollGeometry(region, path);
	return region;
}

function parseMetrics(value: unknown): NormalizedLayoutMetricsV1 {
	const path = "/metrics";
	const object = objectAt(value, path, [
		"snapshot_id",
		"capture_id",
		"action_id",
		"viewport_id",
		"dom_snapshot_id",
		"viewport",
		"page",
		"bounds",
		"regions",
	]);
	return {
		snapshot_id: identifierAt(object.snapshot_id, `${path}/snapshot_id`),
		capture_id: identifierAt(object.capture_id, `${path}/capture_id`),
		action_id: identifierAt(object.action_id, `${path}/action_id`),
		viewport_id: identifierAt(object.viewport_id, `${path}/viewport_id`),
		dom_snapshot_id: identifierAt(
			object.dom_snapshot_id,
			`${path}/dom_snapshot_id`,
		),
		viewport: viewportAt(object.viewport, `${path}/viewport`),
		page: parsePage(object.page),
		bounds: arrayAt(
			object.bounds,
			`${path}/bounds`,
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.bounds,
		).map(parseBounds),
		regions: arrayAt(
			object.regions,
			`${path}/regions`,
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.regions,
		).map(parseRegion),
	};
}

function parseRequirement(
	value: unknown,
	index: number,
): ContentRequirementV1 {
	const path = `/content_requirements/${index}`;
	const object = objectAt(value, path, [
		"requirement_id",
		"target_element_id",
		"required_tag",
		"required_role",
		"required_text",
		"require_accessible_name",
		"critical",
	]);
	const requiredTag =
		object.required_tag === null
			? null
			: stringAt(object.required_tag, `${path}/required_tag`);
	if (requiredTag !== null && !LOWERCASE_TOKEN_PATTERN.test(requiredTag)) {
		return fail("INVALID_SHAPE", `${path}/required_tag`);
	}
	const requiredRole =
		object.required_role === null
			? null
			: stringAt(object.required_role, `${path}/required_role`);
	if (requiredRole !== null && !LOWERCASE_TOKEN_PATTERN.test(requiredRole)) {
		return fail("INVALID_SHAPE", `${path}/required_role`);
	}
	return {
		requirement_id: identifierAt(
			object.requirement_id,
			`${path}/requirement_id`,
		),
		target_element_id: identifierAt(
			object.target_element_id,
			`${path}/target_element_id`,
		),
		required_tag: requiredTag,
		required_role: requiredRole,
		required_text:
			object.required_text === null
				? null
				: boundedTextAt(object.required_text, `${path}/required_text`),
		require_accessible_name: booleanAt(
			object.require_accessible_name,
			`${path}/require_accessible_name`,
		),
		critical: booleanAt(object.critical, `${path}/critical`),
	};
}

function assertUnique(values: readonly string[], path: string): void {
	const seen = new Set<string>();
	for (const value of values) {
		if (seen.has(value)) fail("DUPLICATE_ID", path);
		seen.add(value);
	}
}

function assertIdentity(actual: string, expected: string, path: string): void {
	if (actual !== expected) fail("CROSS_REFERENCE_MISMATCH", path);
}

function assertCrossReferences(evidence: WebsiteVisualEvidenceV1): void {
	const { capture, dom, screenshot, metrics } = evidence;
	assertIdentity(dom.capture_id, capture.capture_id, "/dom/capture_id");
	assertIdentity(dom.action_id, capture.action_id, "/dom/action_id");
	assertIdentity(dom.viewport_id, capture.viewport_id, "/dom/viewport_id");
	assertIdentity(metrics.capture_id, capture.capture_id, "/metrics/capture_id");
	assertIdentity(metrics.action_id, capture.action_id, "/metrics/action_id");
	assertIdentity(
		metrics.viewport_id,
		capture.viewport_id,
		"/metrics/viewport_id",
	);
	assertIdentity(
		metrics.dom_snapshot_id,
		dom.snapshot_id,
		"/metrics/dom_snapshot_id",
	);
	assertIdentity(
		screenshot.capture_id,
		capture.capture_id,
		"/screenshot/capture_id",
	);
	assertIdentity(
		screenshot.dom_snapshot_id,
		dom.snapshot_id,
		"/screenshot/dom_snapshot_id",
	);
	assertIdentity(
		screenshot.metrics_snapshot_id,
		metrics.snapshot_id,
		"/screenshot/metrics_snapshot_id",
	);
	assertIdentity(
		screenshot.artifact.action_id,
		capture.action_id,
		"/screenshot/artifact/action_id",
	);
	if (
		screenshot.artifact.viewport.width !== metrics.viewport.width ||
		screenshot.artifact.viewport.height !== metrics.viewport.height
	) {
		fail("CROSS_REFERENCE_MISMATCH", "/screenshot/artifact/viewport");
	}

	assertUnique(
		dom.elements.map((element) => element.element_id),
		"/dom/elements/element_id",
	);
	assertUnique(
		metrics.bounds.map((bounds) => bounds.bounds_id),
		"/metrics/bounds/bounds_id",
	);
	assertUnique(
		metrics.bounds.map((bounds) => bounds.element_id),
		"/metrics/bounds/element_id",
	);
	assertUnique(
		metrics.regions.map((region) => region.region_id),
		"/metrics/regions/region_id",
	);
	assertUnique(
		evidence.content_requirements.map(
			(requirement) => requirement.requirement_id,
		),
		"/content_requirements/requirement_id",
	);
	assertUnique(
		evidence.allowed_horizontal_overflow_region_ids,
		"/allowed_horizontal_overflow_region_ids",
	);

	const elements = new Map(
		dom.elements.map((element) => [element.element_id, element]),
	);
	const boundsById = new Map(
		metrics.bounds.map((bounds) => [bounds.bounds_id, bounds]),
	);
	const boundsByElement = new Map(
		metrics.bounds.map((bounds) => [bounds.element_id, bounds]),
	);
	const regions = new Map(
		metrics.regions.map((region) => [region.region_id, region]),
	);

	for (const element of dom.elements) {
		const elementBounds = boundsByElement.get(element.element_id);
		if (element.visibility === "visible") {
			if (
				element.bounds_id === null ||
				!elementBounds ||
				elementBounds.bounds_id !== element.bounds_id
			) {
				fail("CROSS_REFERENCE_MISMATCH", "/dom/elements/bounds_id");
			}
		} else if (element.bounds_id !== null || elementBounds) {
			fail("CROSS_REFERENCE_MISMATCH", "/dom/elements/bounds_id");
		}
		if (
			element.parent_element_id !== null &&
			(!elements.has(element.parent_element_id) ||
				element.parent_element_id === element.element_id)
		) {
			fail("CROSS_REFERENCE_MISMATCH", "/dom/elements/parent_element_id");
		}
		if (element.region_id !== null && !regions.has(element.region_id)) {
			fail("CROSS_REFERENCE_MISMATCH", "/dom/elements/region_id");
		}
	}

	for (const bounds of metrics.bounds) {
		const element = elements.get(bounds.element_id);
		if (
			element?.visibility !== "visible" ||
			element.bounds_id !== bounds.bounds_id
		) {
			fail("CROSS_REFERENCE_MISMATCH", "/metrics/bounds");
		}
	}

	for (const element of dom.elements) {
		const visited = new Set<string>();
		let cursor: NormalizedDomElementV1 | undefined = element;
		while (cursor && cursor.parent_element_id !== null) {
			if (visited.has(cursor.element_id)) {
				fail("CROSS_REFERENCE_MISMATCH", "/dom/elements/parent_element_id");
			}
			visited.add(cursor.element_id);
			cursor = elements.get(cursor.parent_element_id);
		}
	}

	for (const region of metrics.regions) {
		const element = elements.get(region.element_id);
		const bounds = boundsById.get(region.bounds_id);
		if (
			!element ||
			!bounds ||
			element.visibility !== "visible" ||
			element.bounds_id !== region.bounds_id ||
			bounds.element_id !== region.element_id
		) {
			fail("CROSS_REFERENCE_MISMATCH", "/metrics/regions");
		}
	}

	for (const regionId of evidence.allowed_horizontal_overflow_region_ids) {
		if (!regions.has(regionId)) {
			fail(
				"CROSS_REFERENCE_MISMATCH",
				"/allowed_horizontal_overflow_region_ids",
			);
		}
	}
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

export function parseWebsiteVisualEvidence(
	value: unknown,
): WebsiteVisualEvidenceV1 {
	const serializedBytes = inspectJsonTree(value, "", new WeakSet<object>(), 0);
	if (
		serializedBytes > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.totalSerializedBytes
	) {
		fail("LIMIT_EXCEEDED", "/");
	}
	const object = objectAt(value, "", [
		"schema_version",
		"capture",
		"dom",
		"screenshot",
		"metrics",
		"content_requirements",
		"allowed_horizontal_overflow_region_ids",
	]);
	const evidence: WebsiteVisualEvidenceV1 = {
		schema_version: literalAt(object.schema_version, "/schema_version", 1),
		capture: parseCapture(object.capture),
		dom: parseDom(object.dom),
		screenshot: parseScreenshot(object.screenshot),
		metrics: parseMetrics(object.metrics),
		content_requirements: arrayAt(
			object.content_requirements,
			"/content_requirements",
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.contentRequirements,
		).map(parseRequirement),
		allowed_horizontal_overflow_region_ids: arrayAt(
			object.allowed_horizontal_overflow_region_ids,
			"/allowed_horizontal_overflow_region_ids",
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.allowedHorizontalOverflowRegionIds,
		).map((regionId, index) =>
			identifierAt(
				regionId,
				`/allowed_horizontal_overflow_region_ids/${index}`,
			),
		),
	};
	assertCrossReferences(evidence);
	return deepFreeze(evidence);
}

type FindingCandidate = Omit<WebsiteVisualFindingV1, "finding_id">;
type RedactionCandidate = {
	key: string;
	classification: "canary" | "credential";
	field_path: string;
	replacement: "[REDACTED]";
	match_count: number;
};

function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function findingSortKey(finding: FindingCandidate): string {
	return [
		finding.code,
		finding.region_id ?? "",
		finding.element_ids.join(","),
		finding.bounds_ids.join(","),
		finding.requirement_id ?? "",
		finding.redaction_id ?? "",
	].join("\u0000");
}

function intersectsBeyondTolerance(
	left: NormalizedBoundsV1,
	right: NormalizedBoundsV1,
): boolean {
	const overlapWidth =
		Math.min(left.x + left.width, right.x + right.width) -
		Math.max(left.x, right.x);
	const overlapHeight =
		Math.min(left.y + left.height, right.y + right.height) -
		Math.max(left.y, right.y);
	return (
		overlapWidth > GEOMETRY_TOLERANCE && overlapHeight > GEOMETRY_TOLERANCE
	);
}

function isAncestor(
	ancestorId: string,
	descendantId: string,
	elements: ReadonlyMap<string, NormalizedDomElementV1>,
): boolean {
	let cursor = elements.get(descendantId);
	while (cursor && cursor.parent_element_id !== null) {
		if (cursor.parent_element_id === ancestorId) return true;
		cursor = elements.get(cursor.parent_element_id);
	}
	return false;
}

function isOutside(
	inner: NormalizedBoundsV1,
	outer: { x: number; y: number; width: number; height: number },
): boolean {
	return (
		inner.x < outer.x - GEOMETRY_TOLERANCE ||
		inner.y < outer.y - GEOMETRY_TOLERANCE ||
		inner.x + inner.width > outer.x + outer.width + GEOMETRY_TOLERANCE ||
		inner.y + inner.height > outer.y + outer.height + GEOMETRY_TOLERANCE
	);
}

function countMatches(value: string, pattern: RegExp): number {
	return Array.from(value.matchAll(pattern)).length;
}

function collectRedactions(
	evidence: WebsiteVisualEvidenceV1,
): RedactionCandidate[] {
	const fields: Array<{ path: string; value: string }> = [
		{ path: "/dom/document/title", value: evidence.dom.document.title },
	];
	for (let index = 0; index < evidence.dom.elements.length; index += 1) {
		const element = evidence.dom.elements[index];
		fields.push(
			{ path: `/dom/elements/${index}/text`, value: element.text },
			{
				path: `/dom/elements/${index}/accessible_name`,
				value: element.accessible_name,
			},
		);
	}
	const recognizers: ReadonlyArray<{
		classification: "canary" | "credential";
		pattern: RegExp;
	}> = [
		{
			classification: "canary",
			pattern: /\bNIMBLINGS_WEBVIS_CANARY_[A-Za-z0-9._:-]+\b/g,
		},
		{
			classification: "credential",
			pattern:
				/\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;]+)/gi,
		},
		{
			classification: "credential",
			pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}\b/gi,
		},
	];
	const candidates = new Map<string, RedactionCandidate>();
	for (const field of fields) {
		for (const recognizer of recognizers) {
			const count = countMatches(field.value, recognizer.pattern);
			if (count === 0) continue;
			const key = `${recognizer.classification}\u0000${field.path}`;
			const existing = candidates.get(key);
			if (existing) {
				existing.match_count += count;
			} else {
				if (candidates.size >= WEBSITE_VISUAL_CONTRACT_LIMITS_V1.redactions) {
					return fail("LIMIT_EXCEEDED", "/redactions");
				}
				candidates.set(key, {
					key,
					classification: recognizer.classification,
					field_path: field.path,
					replacement: "[REDACTED]",
					match_count: count,
				});
			}
		}
	}
	return [...candidates.values()].sort((left, right) =>
		compareStrings(left.key, right.key),
	);
}

function finding(
	code: WebsiteVisualFindingCode,
	options: Partial<Omit<FindingCandidate, "code">> = {},
): FindingCandidate {
	return {
		code,
		element_ids: options.element_ids ?? [],
		bounds_ids: options.bounds_ids ?? [],
		region_id: options.region_id ?? null,
		requirement_id: options.requirement_id ?? null,
		redaction_id: options.redaction_id ?? null,
	};
}

export function validateWebsiteVisualEvidence(
	evidence: WebsiteVisualEvidenceV1,
): WebsiteVisualValidatorReportV1 {
	const elements = new Map(
		evidence.dom.elements.map((element) => [element.element_id, element]),
	);
	const bounds = new Map(
		evidence.metrics.bounds.map((item) => [item.bounds_id, item]),
	);
	const regions = new Map(
		evidence.metrics.regions.map((region) => [region.region_id, region]),
	);
	const ordinaryCandidates: FindingCandidate[] = [];
	const pushFinding = (candidate: FindingCandidate): void => {
		if (
			ordinaryCandidates.length >=
			WEBSITE_VISUAL_CONTRACT_LIMITS_V1.ordinaryFindings
		) {
			fail("LIMIT_EXCEEDED", "/findings");
		}
		ordinaryCandidates.push(candidate);
	};

	const overlapElements = evidence.dom.elements
		.filter((element) => element.visibility === "visible" && element.critical)
		.sort((left, right) => compareStrings(left.element_id, right.element_id));
	for (let leftIndex = 0; leftIndex < overlapElements.length; leftIndex += 1) {
		const left = overlapElements[leftIndex];
		const leftBounds = bounds.get(left.bounds_id as string);
		if (!leftBounds) continue;
		for (
			let rightIndex = leftIndex + 1;
			rightIndex < overlapElements.length;
			rightIndex += 1
		) {
			const right = overlapElements[rightIndex];
			const rightBounds = bounds.get(right.bounds_id as string);
			if (
				!rightBounds ||
				isAncestor(left.element_id, right.element_id, elements) ||
				isAncestor(right.element_id, left.element_id, elements) ||
				!intersectsBeyondTolerance(leftBounds, rightBounds)
			) {
				continue;
			}
			pushFinding(
				finding("ELEMENT_OVERLAP", {
					element_ids: [left.element_id, right.element_id],
					bounds_ids: [leftBounds.bounds_id, rightBounds.bounds_id],
				}),
			);
		}
	}

	for (const element of evidence.dom.elements) {
		if (
			element.visibility !== "visible" ||
			!element.critical ||
			!element.required_in_viewport
		) {
			continue;
		}
		const elementBounds = bounds.get(element.bounds_id as string);
		if (!elementBounds) continue;
		let clipped = isOutside(elementBounds, {
			x: 0,
			y: 0,
			width: evidence.metrics.viewport.width,
			height: evidence.metrics.viewport.height,
		});
		if (element.region_id !== null) {
			const region = regions.get(element.region_id);
			const regionBounds = region ? bounds.get(region.bounds_id) : undefined;
			if (regionBounds && isOutside(elementBounds, regionBounds))
				clipped = true;
		}
		if (clipped) {
			pushFinding(
				finding("ELEMENT_CLIPPED", {
					element_ids: [element.element_id],
					bounds_ids: [elementBounds.bounds_id],
					region_id: element.region_id,
				}),
			);
		}
	}

	if (
		evidence.metrics.page.scroll_width >
		evidence.metrics.page.client_width + GEOMETRY_TOLERANCE
	) {
		pushFinding(finding("PAGE_HORIZONTAL_OVERFLOW"));
	}

	const allowlistedRegions = new Set(
		evidence.allowed_horizontal_overflow_region_ids,
	);
	for (const region of evidence.metrics.regions) {
		if (region.scroll_width <= region.client_width + GEOMETRY_TOLERANCE) {
			continue;
		}
		if (region.overflow_x === "hidden") {
			pushFinding(
				finding("REGION_CLIPPED_CONTENT", {
					element_ids: [region.element_id],
					bounds_ids: [region.bounds_id],
					region_id: region.region_id,
				}),
			);
		} else if (!allowlistedRegions.has(region.region_id)) {
			pushFinding(
				finding("REGION_HORIZONTAL_OVERFLOW", {
					element_ids: [region.element_id],
					bounds_ids: [region.bounds_id],
					region_id: region.region_id,
				}),
			);
		}
	}

	for (const requirement of evidence.content_requirements) {
		const element = elements.get(requirement.target_element_id);
		if (!element) {
			pushFinding(
				finding("CONTENT_REQUIREMENT_MISSING", {
					element_ids: [requirement.target_element_id],
					requirement_id: requirement.requirement_id,
				}),
			);
			continue;
		}
		const invalid =
			(requirement.required_tag !== null &&
				element.tag_name !== requirement.required_tag) ||
			(requirement.required_role !== null &&
				element.role !== requirement.required_role) ||
			(requirement.required_text !== null &&
				!element.text.includes(requirement.required_text)) ||
			(requirement.require_accessible_name &&
				element.accessible_name.trim().length === 0);
		if (invalid) {
			pushFinding(
				finding("BEHAVIORAL_CONTENT_INVALID", {
					element_ids: [element.element_id],
					bounds_ids: element.bounds_id === null ? [] : [element.bounds_id],
					region_id: element.region_id,
					requirement_id: requirement.requirement_id,
				}),
			);
		}
	}

	const redactionCandidates = collectRedactions(evidence);
	const redactions: WebsiteVisualRedactionV1[] = redactionCandidates.map(
		(candidate, index) => ({
			redaction_id: `redaction-${String(index + 1).padStart(4, "0")}`,
			classification: candidate.classification,
			field_path: candidate.field_path,
			replacement: candidate.replacement,
			match_count: candidate.match_count,
		}),
	);
	const sensitiveCandidates = redactions.map((redaction) =>
		finding("SENSITIVE_CONTENT_REDACTED", {
			redaction_id: redaction.redaction_id,
		}),
	);
	const candidates = [...ordinaryCandidates, ...sensitiveCandidates];
	if (candidates.length > WEBSITE_VISUAL_CONTRACT_LIMITS_V1.findings) {
		return fail("LIMIT_EXCEEDED", "/findings");
	}

	const findings = candidates
		.sort((left, right) =>
			compareStrings(findingSortKey(left), findingSortKey(right)),
		)
		.map<WebsiteVisualFindingV1>((candidate, index) => ({
			finding_id: `finding-${String(index + 1).padStart(4, "0")}`,
			...candidate,
		}));
	const report: WebsiteVisualValidatorReportV1 = {
		schema_version: 1,
		evidence_scope: "normalized_static_contract",
		browser_acceptance: "not_evaluated",
		status: findings.length === 0 ? "no_static_findings" : "findings",
		capture_id: evidence.capture.capture_id,
		dom_snapshot_id: evidence.dom.snapshot_id,
		metrics_snapshot_id: evidence.metrics.snapshot_id,
		screenshot_id: evidence.screenshot.screenshot_id,
		finding_count: findings.length,
		redaction_count: redactions.length,
		findings,
		redactions,
	};
	return deepFreeze(report);
}
