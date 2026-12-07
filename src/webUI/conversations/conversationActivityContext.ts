import { createContext } from "react";
import { type LiveStatus } from "../data/liveConnection";


export const ConversationActivityContext = createContext<{
	live: LiveStatus;
	sessionStatus?: "running" | "pausing" | "paused";
	readStateUncertain?: boolean;
}>({ live: "Live" });
