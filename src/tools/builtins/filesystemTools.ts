import { attachmentExportHandler } from "./attachmentExport";
import { attachmentListHandler } from "./attachmentList";
export { attachmentExportHandler, attachmentListHandler };
import type { AnyToolHandler } from "../types";
import {
	fileReadHandler,
	fileUpdateHandler,
	fileWriteHandler,
} from "./filesystemFileTools";
import {
	searchGlobHandler,
	searchGrepHandler,
} from "./filesystemSearchTools";
import type { FileSystemToolHandlersInput } from "./filesystemToolSupport";
import { imageReadHandler } from "./imageRead";

export {
	FILE_READ_TOOL_ID,
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
	IMAGE_READ_TOOL_ID,
	SEARCH_GLOB_TOOL_ID,
	SEARCH_GREP_TOOL_ID,
} from "../toolIds";
export type { FileSystemToolHandlersInput } from "./filesystemToolSupport";
export {
	fileReadHandler,
	fileUpdateHandler,
	fileWriteHandler,
} from "./filesystemFileTools";
export {
	searchGlobHandler,
	searchGrepHandler,
} from "./filesystemSearchTools";
export { imageReadHandler } from "./imageRead";

export function createFileSystemToolHandlers(
	input: FileSystemToolHandlersInput = {},
): AnyToolHandler[] {
	return [
		fileReadHandler(input),
		fileWriteHandler(input),
		fileUpdateHandler(input),
		imageReadHandler(input),
		searchGlobHandler(input),
		searchGrepHandler(input),
		attachmentExportHandler(input),
		attachmentListHandler(),
	];
}
