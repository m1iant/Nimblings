import { createContext } from "react";
import type { SelectedAsyncWork, SessionBackgroundViewModel } from "./sessionBackground";

export const SessionBackgroundContext = createContext<{
	model: SessionBackgroundViewModel;
	selectedAsyncWork?: SelectedAsyncWork;
	selectAsyncWork?: (work: SelectedAsyncWork | undefined, options?: { toggle?: boolean; reveal?: boolean; fromDetail?: boolean }) => void;
	revealBackgroundItem: (rowId: string) => void;
} | undefined>(undefined);
