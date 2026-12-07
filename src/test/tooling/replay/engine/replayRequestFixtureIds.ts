/** Fixed inputs owned by the request comparison tools, never the formal Scenario registry. */
export const REPLAY_REQUEST_FIXTURE_IDS = Object.freeze([
	"request-captain-ainode",
	"request-teammate",
	"request-compaction",
	"request-input-answer",
	"request-queued-guidance",
] as const);

export const TURN_LOOP_REQUEST_FIXTURE_IDS = Object.freeze([
	"request-captain-forced-compaction",
	"request-node-forced-compaction",
	"request-captain-mixed-spawn",
	"request-captain-mixed-questionnaire",
	"request-node-mixed-graph",
	"request-node-mixed-spawn",
	"request-node-mixed-questionnaire",
	"request-teammate-node-max-turns",
] as const);

/** Only the request comparison entry opts into this combined, closed set. */
export const REQUEST_COMPARISON_FIXTURE_IDS = Object.freeze([
	...REPLAY_REQUEST_FIXTURE_IDS,
	...TURN_LOOP_REQUEST_FIXTURE_IDS,
]);
export type TurnLoopRequestFixtureId = (typeof TURN_LOOP_REQUEST_FIXTURE_IDS)[number];
export type ReplayRequestFixtureId = (typeof REQUEST_COMPARISON_FIXTURE_IDS)[number];
