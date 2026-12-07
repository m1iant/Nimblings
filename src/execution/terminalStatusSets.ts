/** SQL lists of terminal statuses, for `status IN ${...}` / `NOT IN ${...}` inside a query. */
/** A Turn has ended. */
export const TERMINAL_TURN_STATUSES_SQL = "('completed','failed','cancelled','interrupted')";
/** A FlowRun or NodeRun has ended. */
export const TERMINAL_RUN_STATUSES_SQL = "('succeeded','failed','cancelled','interrupted')";
