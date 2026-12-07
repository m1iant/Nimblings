import {
	type BuildGraphCanvasDTOInput,
	type GraphCanvasDTO,
	buildGraphCanvasDTO,
	buildGraphCanvasDTOWithLayout,
} from "../../graphCanvas";
import type { AppServerContext } from "../bootstrap/contextTypes";

export async function buildAppServerGraphCanvasDTO(
	context: AppServerContext,
	input: BuildGraphCanvasDTOInput,
): Promise<GraphCanvasDTO> {
	if (!context.graphLayoutEngine) return buildGraphCanvasDTO(input);
	return buildGraphCanvasDTOWithLayout({
		...input,
		layout_engine: context.graphLayoutEngine,
		layout_cache: context.graphLayoutCache,
	});
}
