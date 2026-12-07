import type { ModelResponse } from "../../../../model";
import { refusalScene } from "../toolRefusalScenes";
import { judgeVisibilityReply } from "./toolVisibilityCommon";

const scene = refusalScene(process.env.NIMBLINGS_REFUSAL_SCENE ?? "");
export const judge = (response: ModelResponse) => judgeVisibilityReply(response, scene, process.env.NIMBLINGS_REFUSAL_PROJECT_ROOT);
