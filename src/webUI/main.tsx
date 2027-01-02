import "@xyflow/react/dist/style.css";
import "streamdown/styles.css";
import { createRoot } from "react-dom/client";
import { lazy, Suspense } from "react";
import "./styles.css";
import "./conversation-presentation.css";
import "./detail-layout.css";
import "./theme-notebook.css";
import "./graph-canvas.css";
import "./sidebar.css";
import "./conversation-alignment.css";
import { restoreTheme } from "./components/theme";
import { AuthGate } from "./components/authGate";

window.addEventListener(
	"error",
	(event) => {
		if (isResizeObserverLoopError(event.message)) {
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	},
	true,
);

restoreTheme();

const root = document.getElementById("root");

if (!root) {
	throw new Error("Nimblings root element is missing.");
}

const params = new URLSearchParams(window.location.search);
const Page = params.get("manage") === "1"
	? lazy(() => import("./manage/managePage"))
	: params.has("file") || params.get("files") === "1"
	? lazy(() => import("./files/workspaceFilesPage"))
	: lazy(() => import("./chatRoot"));

createRoot(root).render(
	<AuthGate>
		<Suspense fallback={<div className="empty-panel" role="status">Loading…</div>}>
			<Page />
		</Suspense>
	</AuthGate>,
);

function isResizeObserverLoopError(message: string | undefined): boolean {
	return (
		message === "ResizeObserver loop completed with undelivered notifications." ||
		message === "ResizeObserver loop limit exceeded"
	);
}
