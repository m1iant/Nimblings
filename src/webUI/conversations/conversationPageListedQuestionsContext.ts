import { createContext } from "react";


/**
 * Questions the page already lists by itself. The Captain page lists every waiting
 * question of the active FlowRuns above the composer, so a FlowRun card does
 * not repeat them.
 */
export const PageListedQuestionsContext = createContext<ReadonlySet<string>>(new Set());
