import "@xyflow/react/dist/style.css";
import "streamdown/styles.css";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { ConversationInputStoreProvider } from "./conversations/input/conversationInputProvider";
import { QueryProvider } from "./data/queryClient";
import "./styles.css";
import "./conversation-presentation.css";
import "./detail-layout.css";
import "./theme-notebook.css";
import "./graph-canvas.css";
import "./sidebar.css";
import "./conversation-alignment.css";
import { restoreTheme } from "./components/theme";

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

createRoot(root).render(
	<QueryProvider>
		<ConversationInputStoreProvider><App /></ConversationInputStoreProvider>
	</QueryProvider>,
);

function isResizeObserverLoopError(message: string | undefined): boolean {
	return (
		message === "ResizeObserver loop completed with undelivered notifications." ||
		message === "ResizeObserver loop limit exceeded"
	);
}
