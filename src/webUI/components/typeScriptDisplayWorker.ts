import {
	formatTypeScriptCore,
	type TypeScriptFormatKind,
} from "./typeScriptDisplayFormat";

type WorkerRequest = {
	id: number;
	code: string;
	kind: Exclude<TypeScriptFormatKind, "off">;
	mode: "auto" | "manual";
};

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
	const { id, code, kind, mode } = event.data;
	void formatTypeScriptCore(code, kind, mode).then((outcome) => {
		self.postMessage({ id, outcome });
	});
};
