/**
 * Names that mark a Conversation Item's kind inside its JSON body. They live in their own leaf module so SQL that must be built when the
 * schema text is built (a trigger that asks whether a Turn keeps its history) can use them without importing the fact owners that
 * write those Items, which import the schema in turn.
 */
export const AI_NODE_VISIT_FRAME_KIND = "aiNodeVisitFrame";
export const CONTEXT_CHECKPOINT_KIND = "contextCheckpoint";
