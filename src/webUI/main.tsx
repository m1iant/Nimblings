import "@xyflow/react/dist/style.css";
import "streamdown/styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { ConversationInputStoreProvider } from "./conversations/input/conversationInputProvider";
import { useReadQuery } from "./data/readQuery";
import { workspaceClient } from "./navigation/workspaceClient";
import { QueryProvider } from "./data/queryClient";
import "./styles.css";
import "./conversation-presentation.css";
import "./detail-layout.css";
import "./theme-notebook.css";
import "./graph-canvas.css";
import "./sidebar.css";
import "./conversation-alignment.css";
import { restoreTheme } from "./components/theme";
import { AuthGate } from "./components/authGate";
import {
	parseWorkspaceFileViewerLocation,
	WorkspaceFileViewerPage,
} from "./components/workspaceFileViewer";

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

const fileViewerTarget = parseWorkspaceFileViewerLocation(window.location.search);

createRoot(root).render(
	<AuthGate>
		{fileViewerTarget ? (
			<WorkspaceFileViewerPage
				path={fileViewerTarget.path}
				line={fileViewerTarget.line}
			/>
		) : (
			<QueryProvider>
				<WorkspaceApp />
			</QueryProvider>
		)}
	</AuthGate>,
);

function WorkspaceApp() {
	const workspace = useReadQuery(["workspace", "bootstrap"], ({ timeoutMs }) =>
		workspaceClient.bootstrap({ timeoutMs }),
	);
	// Never restore a queue until the server has identified its workspace.
	if (workspace.isPending && !workspace.isPaused) return <div role="status">Opening workspace…</div>;
	const scope = workspace.displayData?.workspace_scope ?? null;
	return (
		<ConversationInputStoreProvider key={scope ?? "offline"} storageScope={scope}>
			<App />
		</ConversationInputStoreProvider>
	);
}

function isResizeObserverLoopError(message: string | undefined): boolean {
	return (
		message === "ResizeObserver loop completed with undelivered notifications." ||
		message === "ResizeObserver loop limit exceeded"
	);
}
