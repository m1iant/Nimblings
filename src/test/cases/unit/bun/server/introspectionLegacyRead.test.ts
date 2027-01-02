import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerContext } from "../../../../../server";
import { createAppServerHttpReadRouter } from "../../../../../server/http/readRouter";
import type { JsonValue } from "../../../../../core";
import {
	completeModelCall,
	completeToolInvocation,
	ensureCaptainActorConversation,
	startModelCall,
	startToolInvocation,
	startTurn,
} from "../../../../../storage";
import { admitConversationTurn } from "../../../../support/fixtures/server/conversationFreshFixture.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const AT = "2030-01-01T00:00:00.000Z";
afterEach(() => vi.useRealTimers());

describe("saved legacy Introspection reads", () => {
	it("keeps complete Operation and Conversation responses readable for both old shapes and current validation failures", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(AT);
		const responses = [];
		for (const shape of ["structured", "records"] as const) {
			for (const outcome of ["success", "failure"] as const) {
				const structured: JsonValue = shape === "structured"
					? { query_kind: "operations", evidence: [{ operation_id: "saved_old_operation" }] }
					: { records: [{ ordinal: 0, value: { operation_id: "saved_old_operation" } }] };
				const result = await legacyResponses(structured, outcome);
				expect(result.operation.statusCode).toBe(200);
				expect(result.conversation.statusCode).toBe(200);
				responses.push({ shape, outcome, ...result });
			}
		}
		// Complete HTTP bodies, including validation and Conversation tool rows.
		// The legacy structured payload is deliberately not a behavioral result.
		expect(responses).toMatchInlineSnapshot(`
			[
			  {
			    "conversation": {
			      "body": {
			        "conversation": {
			          "conversation_id": "conversation_captain",
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "model_selection": {
			            "control": {
			              "conversation_id": "conversation_captain",
			              "editable": false,
			              "inherited": {
			                "effort_source": "unavailable",
			                "model_id": null,
			                "provider_id": null,
			                "reasoning_effort": null,
			              },
			              "model_id": null,
			              "provider_id": null,
			              "reasoning_effort": null,
			              "revision": 0,
			              "session_id": "session_test",
			              "unavailable_reason": "Runtime model configuration is unavailable.",
			            },
			            "effort_source": "unavailable",
			            "model_id": null,
			            "provider_id": null,
			            "reasoning_effort": null,
			            "scope": "captain",
			            "source": "current_configuration",
			            "status": "unavailable",
			            "unavailable_reason": "Runtime model configuration is unavailable.",
			          },
			          "owner": {
			            "actor_id": "actor_captain",
			            "actor_kind": "captain",
			            "kind": "actor",
			            "lifecycle": "active",
			          },
			          "status": "open",
			          "target_ref": {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          "title": "",
			        },
			        "conversation_id": "conversation_captain",
			        "conversation_status": "open",
			        "has_more_queued_inputs": false,
			        "has_older_turns": false,
			        "input_capabilities": {
			          "clear": {
			            "available": true,
			          },
			          "edit": {
			            "available": false,
			            "reason": "queue_edit_unsupported",
			          },
			          "guide": {
			            "available": false,
			            "reason": "steer_runtime_unsupported",
			          },
			          "hold": {
			            "available": true,
			          },
			          "interrupt": {
			            "available": true,
			          },
			          "move": {
			            "available": false,
			            "reason": "queue_neighbor_stale",
			          },
			          "release": {
			            "available": true,
			          },
			          "retarget_as_queue": {
			            "available": false,
			            "reason": "steer_source_missing",
			          },
			          "run_now": {
			            "available": false,
			            "reason": "interrupt_runtime_unsupported",
			          },
			          "send": {
			            "available": true,
			          },
			        },
			        "kind": "conversation",
			        "limits": {
			          "item_preview_chars": 16384,
			          "queued_inputs": 40,
			          "turns": 40,
			        },
			        "pending_agent_messages": [],
			        "pending_input_requests": [],
			        "queued_inputs": [],
			        "read_model_hints": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_page",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "recent_turns": [
			          {
			            "actor": {
			              "actor_id": "actor_captain",
			              "actor_kind": "captain",
			              "kind": "actor",
			              "lifecycle": "active",
			            },
			            "conversation_id": "conversation_captain",
			            "created_at": "2030-01-01T00:00:00.000Z",
			            "dependencies": [
			              {
			                "kind": "tool_operation",
			                "operation_status": "finished",
			                "outcome": "success",
			                "tool_id": "tool:introspection.query",
			                "tool_invocation_id": "operation_legacy",
			              },
			            ],
			            "input_item": {
			              "accepted_client_command_id": "client_command_legacy",
			              "accepted_command_id": "command_legacy",
			              "artifact_refs": [],
			              "body": {
			                "kind": "text",
			                "max_chars": 25,
			                "omitted_chars": 0,
			                "text": "Read saved Introspection.",
			                "truncated": false,
			              },
			              "conversation_id": "conversation_captain",
			              "created_at": "2030-01-01T00:00:00.000Z",
			              "item_id": "item_input",
			              "item_kind": "user_input",
			              "item_ordinal": 1,
			            },
			            "input_item_id": "item_input",
			            "items": [
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_call",
			                "item_kind": "tool_call",
			                "item_ordinal": 2,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "success",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation completed successfully.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "success",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_result",
			                "item_kind": "tool_result",
			                "item_ordinal": 3,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "success",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation completed successfully.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "success",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			            ],
			            "ready_event_seq": 15,
			            "retry_captain_turn_id": "turn_legacy",
			            "retry_ordinal": 0,
			            "started_at": "2030-01-01T00:00:00.000Z",
			            "status": "queued",
			            "target_ref": {
			              "conversation_id": "conversation_captain",
			              "kind": "conversation_turn",
			              "session_id": "session_test",
			              "turn_id": "turn_legacy",
			            },
			            "turn_id": "turn_legacy",
			            "turn_ordinal": 1,
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "reopen_state": {
			          "blockers": [],
			          "can_release": false,
			          "first_runtime": false,
			          "new_conversation": false,
			          "notice_opening_pending": false,
			          "pending_ordinary_count": 0,
			          "queue_held": false,
			        },
			        "session_id": "session_test",
			        "status": "ok",
			        "target_ref": {
			          "conversation_id": "conversation_captain",
			          "kind": "conversation",
			          "session_id": "session_test",
			        },
			        "title": "",
			        "turn_interrupt": {
			          "available": true,
			          "expected_turn_id": "turn_legacy",
			        },
			      },
			      "statusCode": 200,
			    },
			    "operation": {
			      "body": {
			        "actions": [],
			        "content_refs": [],
			        "detail_kind": "tool",
			        "evidence_refs": [],
			        "launched_by": {
			          "label": "Captain · Turn 1",
			          "target": {
			            "kind": "captain",
			          },
			        },
			        "operation": {
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "operation_id": "operation_legacy",
			          "operation_kind": "tool",
			          "operation_status": "finished",
			          "outcome": "success",
			          "provenance_refs": [],
			          "summary": "Tool invocation completed successfully.",
			          "target_ref": {
			            "kind": "operation",
			            "operation_id": "operation_legacy",
			            "session_id": "session_test",
			          },
			          "terminal_at": "2030-01-01T00:00:00.000Z",
			          "title": "Tool invocation",
			          "tool_id": "tool:introspection.query",
			          "updated_at": "2030-01-01T00:00:00.000Z",
			          "view_boundary": {
			            "kind": "current_latest",
			          },
			        },
			        "parameters": [
			          {
			            "name": "filter",
			            "value": {
			              "operation_status": "finished",
			            },
			          },
			          {
			            "name": "view",
			            "value": "tools",
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "session_id": "session_test",
			        "status": "ok",
			        "summary": "Tool invocation completed successfully.",
			        "title": "Tool invocation",
			        "view": {
			          "content_ref_count": 0,
			          "generic": {
			            "content_ref_count": 0,
			            "has_detail": false,
			            "has_input": true,
			            "has_structured": true,
			            "input": {
			              "has_array_values": false,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": true,
			              "has_string_values": true,
			              "key_count": 2,
			              "key_limit": 8,
			              "keys": [
			                "filter",
			                "view",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "input_ref": "item_call",
			            "invocation_surface": "captain_agent_tool_call",
			            "operation_status": "finished",
			            "outcome": "success",
			            "renderer_hint": "generic",
			            "result_ok": true,
			            "result_ref": "item_result",
			            "result_summary": "Saved Introspection summary.",
			            "structured": {
			              "has_array_values": true,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": false,
			              "has_string_values": true,
			              "key_count": 2,
			              "key_limit": 8,
			              "keys": [
			                "evidence",
			                "query_kind",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "structured_keys": [
			              "evidence",
			              "query_kind",
			            ],
			            "structured_value": {
			              "evidence": [
			                {
			                  "operation_id": "saved_old_operation",
			                },
			              ],
			              "query_kind": "operations",
			            },
			            "tool_detail_kind": "generic",
			            "tool_id": "tool:introspection.query",
			            "tool_invocation_id": "operation_legacy",
			            "ui_text_omitted": false,
			          },
			          "has_detail": false,
			          "has_input": true,
			          "has_structured": true,
			          "input": {
			            "has_array_values": false,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": true,
			            "has_string_values": true,
			            "key_count": 2,
			            "key_limit": 8,
			            "keys": [
			              "filter",
			              "view",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "input_ref": "item_call",
			          "introspection": {
			            "dataset_label": "Tools",
			            "filters": [
			              {
			                "field": "operation_status",
			                "value": "finished",
			              },
			            ],
			            "query_kind": "tools",
			            "result_summary": "Saved Introspection summary.",
			            "scope": "session",
			            "scope_label": "Session",
			          },
			          "invocation_surface": "captain_agent_tool_call",
			          "kind": "tool",
			          "operation_status": "finished",
			          "outcome": "success",
			          "renderer_hint": "generic",
			          "result_ok": true,
			          "result_ref": "item_result",
			          "result_summary": "Saved Introspection summary.",
			          "structured": {
			            "has_array_values": true,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": false,
			            "has_string_values": true,
			            "key_count": 2,
			            "key_limit": 8,
			            "keys": [
			              "evidence",
			              "query_kind",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "structured_keys": [
			            "evidence",
			            "query_kind",
			          ],
			          "structured_value": {
			            "evidence": [
			              {
			                "operation_id": "saved_old_operation",
			              },
			            ],
			            "query_kind": "operations",
			          },
			          "tool_id": "tool:introspection.query",
			          "tool_invocation_id": "operation_legacy",
			          "ui_text_omitted": false,
			        },
			        "view_boundary": {
			          "kind": "current_latest",
			        },
			      },
			      "statusCode": 200,
			    },
			    "outcome": "success",
			    "shape": "structured",
			  },
			  {
			    "conversation": {
			      "body": {
			        "conversation": {
			          "conversation_id": "conversation_captain",
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "model_selection": {
			            "control": {
			              "conversation_id": "conversation_captain",
			              "editable": false,
			              "inherited": {
			                "effort_source": "unavailable",
			                "model_id": null,
			                "provider_id": null,
			                "reasoning_effort": null,
			              },
			              "model_id": null,
			              "provider_id": null,
			              "reasoning_effort": null,
			              "revision": 0,
			              "session_id": "session_test",
			              "unavailable_reason": "Runtime model configuration is unavailable.",
			            },
			            "effort_source": "unavailable",
			            "model_id": null,
			            "provider_id": null,
			            "reasoning_effort": null,
			            "scope": "captain",
			            "source": "current_configuration",
			            "status": "unavailable",
			            "unavailable_reason": "Runtime model configuration is unavailable.",
			          },
			          "owner": {
			            "actor_id": "actor_captain",
			            "actor_kind": "captain",
			            "kind": "actor",
			            "lifecycle": "active",
			          },
			          "status": "open",
			          "target_ref": {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          "title": "",
			        },
			        "conversation_id": "conversation_captain",
			        "conversation_status": "open",
			        "has_more_queued_inputs": false,
			        "has_older_turns": false,
			        "input_capabilities": {
			          "clear": {
			            "available": true,
			          },
			          "edit": {
			            "available": false,
			            "reason": "queue_edit_unsupported",
			          },
			          "guide": {
			            "available": false,
			            "reason": "steer_runtime_unsupported",
			          },
			          "hold": {
			            "available": true,
			          },
			          "interrupt": {
			            "available": true,
			          },
			          "move": {
			            "available": false,
			            "reason": "queue_neighbor_stale",
			          },
			          "release": {
			            "available": true,
			          },
			          "retarget_as_queue": {
			            "available": false,
			            "reason": "steer_source_missing",
			          },
			          "run_now": {
			            "available": false,
			            "reason": "interrupt_runtime_unsupported",
			          },
			          "send": {
			            "available": true,
			          },
			        },
			        "kind": "conversation",
			        "limits": {
			          "item_preview_chars": 16384,
			          "queued_inputs": 40,
			          "turns": 40,
			        },
			        "pending_agent_messages": [],
			        "pending_input_requests": [],
			        "queued_inputs": [],
			        "read_model_hints": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_page",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "recent_turns": [
			          {
			            "actor": {
			              "actor_id": "actor_captain",
			              "actor_kind": "captain",
			              "kind": "actor",
			              "lifecycle": "active",
			            },
			            "conversation_id": "conversation_captain",
			            "created_at": "2030-01-01T00:00:00.000Z",
			            "dependencies": [
			              {
			                "kind": "tool_operation",
			                "operation_status": "finished",
			                "outcome": "failure",
			                "tool_id": "tool:introspection.query",
			                "tool_invocation_id": "operation_legacy",
			              },
			            ],
			            "input_item": {
			              "accepted_client_command_id": "client_command_legacy",
			              "accepted_command_id": "command_legacy",
			              "artifact_refs": [],
			              "body": {
			                "kind": "text",
			                "max_chars": 25,
			                "omitted_chars": 0,
			                "text": "Read saved Introspection.",
			                "truncated": false,
			              },
			              "conversation_id": "conversation_captain",
			              "created_at": "2030-01-01T00:00:00.000Z",
			              "item_id": "item_input",
			              "item_kind": "user_input",
			              "item_ordinal": 1,
			            },
			            "input_item_id": "item_input",
			            "items": [
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_call",
			                "item_kind": "tool_call",
			                "item_ordinal": 2,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "failure",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation failed.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "failure",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_result",
			                "item_kind": "tool_result",
			                "item_ordinal": 3,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "failure",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation failed.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "failure",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			            ],
			            "ready_event_seq": 15,
			            "retry_captain_turn_id": "turn_legacy",
			            "retry_ordinal": 0,
			            "started_at": "2030-01-01T00:00:00.000Z",
			            "status": "queued",
			            "target_ref": {
			              "conversation_id": "conversation_captain",
			              "kind": "conversation_turn",
			              "session_id": "session_test",
			              "turn_id": "turn_legacy",
			            },
			            "turn_id": "turn_legacy",
			            "turn_ordinal": 1,
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "reopen_state": {
			          "blockers": [],
			          "can_release": false,
			          "first_runtime": false,
			          "new_conversation": false,
			          "notice_opening_pending": false,
			          "pending_ordinary_count": 0,
			          "queue_held": false,
			        },
			        "session_id": "session_test",
			        "status": "ok",
			        "target_ref": {
			          "conversation_id": "conversation_captain",
			          "kind": "conversation",
			          "session_id": "session_test",
			        },
			        "title": "",
			        "turn_interrupt": {
			          "available": true,
			          "expected_turn_id": "turn_legacy",
			        },
			      },
			      "statusCode": 200,
			    },
			    "operation": {
			      "body": {
			        "actions": [],
			        "content_refs": [],
			        "detail_kind": "tool",
			        "evidence_refs": [],
			        "launched_by": {
			          "label": "Captain · Turn 1",
			          "target": {
			            "kind": "captain",
			          },
			        },
			        "operation": {
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "operation_id": "operation_legacy",
			          "operation_kind": "tool",
			          "operation_status": "finished",
			          "outcome": "failure",
			          "provenance_refs": [],
			          "summary": "Tool invocation failed.",
			          "target_ref": {
			            "kind": "operation",
			            "operation_id": "operation_legacy",
			            "session_id": "session_test",
			          },
			          "terminal_at": "2030-01-01T00:00:00.000Z",
			          "title": "Tool invocation",
			          "tool_id": "tool:introspection.query",
			          "updated_at": "2030-01-01T00:00:00.000Z",
			          "view_boundary": {
			            "kind": "current_latest",
			          },
			        },
			        "parameters": [
			          {
			            "name": "filter",
			            "value": {
			              "operation_status": "finished",
			            },
			          },
			          {
			            "name": "view",
			            "value": "tools",
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "session_id": "session_test",
			        "status": "ok",
			        "summary": "Tool invocation failed.",
			        "title": "Tool invocation",
			        "view": {
			          "content_ref_count": 0,
			          "error": {
			            "code": "tool_input_invalid",
			            "message": "Invalid $.filter.operation_status in saved input.",
			          },
			          "generic": {
			            "content_ref_count": 0,
			            "error": {
			              "code": "tool_input_invalid",
			              "message": "Invalid $.filter.operation_status in saved input.",
			            },
			            "has_detail": false,
			            "has_input": true,
			            "has_structured": true,
			            "input": {
			              "has_array_values": false,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": true,
			              "has_string_values": true,
			              "key_count": 2,
			              "key_limit": 8,
			              "keys": [
			                "filter",
			                "view",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "input_ref": "item_call",
			            "invocation_surface": "captain_agent_tool_call",
			            "operation_status": "finished",
			            "outcome": "failure",
			            "renderer_hint": "generic",
			            "result_ok": false,
			            "result_ref": "item_result",
			            "result_summary": "Saved Introspection summary.",
			            "structured": {
			              "has_array_values": true,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": false,
			              "has_string_values": true,
			              "key_count": 2,
			              "key_limit": 8,
			              "keys": [
			                "evidence",
			                "query_kind",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "structured_keys": [
			              "evidence",
			              "query_kind",
			            ],
			            "structured_value": {
			              "evidence": [
			                {
			                  "operation_id": "saved_old_operation",
			                },
			              ],
			              "query_kind": "operations",
			            },
			            "tool_detail_kind": "generic",
			            "tool_id": "tool:introspection.query",
			            "tool_invocation_id": "operation_legacy",
			            "ui_text_omitted": false,
			          },
			          "has_detail": false,
			          "has_input": true,
			          "has_structured": true,
			          "input": {
			            "has_array_values": false,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": true,
			            "has_string_values": true,
			            "key_count": 2,
			            "key_limit": 8,
			            "keys": [
			              "filter",
			              "view",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "input_ref": "item_call",
			          "introspection": {
			            "dataset_label": "Tools",
			            "filters": [
			              {
			                "field": "operation_status",
			                "value": "finished",
			              },
			            ],
			            "query_kind": "tools",
			            "result_summary": "Saved Introspection summary.",
			            "scope": "session",
			            "scope_label": "Session",
			            "validation": {
			              "code": "tool_input_invalid",
			              "message": "Invalid $.filter.operation_status in saved input.",
			              "path": "$.filter.operation_status",
			              "status": "invalid",
			            },
			          },
			          "invocation_surface": "captain_agent_tool_call",
			          "kind": "tool",
			          "operation_status": "finished",
			          "outcome": "failure",
			          "renderer_hint": "generic",
			          "result_ok": false,
			          "result_ref": "item_result",
			          "result_summary": "Saved Introspection summary.",
			          "structured": {
			            "has_array_values": true,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": false,
			            "has_string_values": true,
			            "key_count": 2,
			            "key_limit": 8,
			            "keys": [
			              "evidence",
			              "query_kind",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "structured_keys": [
			            "evidence",
			            "query_kind",
			          ],
			          "structured_value": {
			            "evidence": [
			              {
			                "operation_id": "saved_old_operation",
			              },
			            ],
			            "query_kind": "operations",
			          },
			          "tool_id": "tool:introspection.query",
			          "tool_invocation_id": "operation_legacy",
			          "ui_text_omitted": false,
			        },
			        "view_boundary": {
			          "kind": "current_latest",
			        },
			      },
			      "statusCode": 200,
			    },
			    "outcome": "failure",
			    "shape": "structured",
			  },
			  {
			    "conversation": {
			      "body": {
			        "conversation": {
			          "conversation_id": "conversation_captain",
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "model_selection": {
			            "control": {
			              "conversation_id": "conversation_captain",
			              "editable": false,
			              "inherited": {
			                "effort_source": "unavailable",
			                "model_id": null,
			                "provider_id": null,
			                "reasoning_effort": null,
			              },
			              "model_id": null,
			              "provider_id": null,
			              "reasoning_effort": null,
			              "revision": 0,
			              "session_id": "session_test",
			              "unavailable_reason": "Runtime model configuration is unavailable.",
			            },
			            "effort_source": "unavailable",
			            "model_id": null,
			            "provider_id": null,
			            "reasoning_effort": null,
			            "scope": "captain",
			            "source": "current_configuration",
			            "status": "unavailable",
			            "unavailable_reason": "Runtime model configuration is unavailable.",
			          },
			          "owner": {
			            "actor_id": "actor_captain",
			            "actor_kind": "captain",
			            "kind": "actor",
			            "lifecycle": "active",
			          },
			          "status": "open",
			          "target_ref": {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          "title": "",
			        },
			        "conversation_id": "conversation_captain",
			        "conversation_status": "open",
			        "has_more_queued_inputs": false,
			        "has_older_turns": false,
			        "input_capabilities": {
			          "clear": {
			            "available": true,
			          },
			          "edit": {
			            "available": false,
			            "reason": "queue_edit_unsupported",
			          },
			          "guide": {
			            "available": false,
			            "reason": "steer_runtime_unsupported",
			          },
			          "hold": {
			            "available": true,
			          },
			          "interrupt": {
			            "available": true,
			          },
			          "move": {
			            "available": false,
			            "reason": "queue_neighbor_stale",
			          },
			          "release": {
			            "available": true,
			          },
			          "retarget_as_queue": {
			            "available": false,
			            "reason": "steer_source_missing",
			          },
			          "run_now": {
			            "available": false,
			            "reason": "interrupt_runtime_unsupported",
			          },
			          "send": {
			            "available": true,
			          },
			        },
			        "kind": "conversation",
			        "limits": {
			          "item_preview_chars": 16384,
			          "queued_inputs": 40,
			          "turns": 40,
			        },
			        "pending_agent_messages": [],
			        "pending_input_requests": [],
			        "queued_inputs": [],
			        "read_model_hints": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_page",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "recent_turns": [
			          {
			            "actor": {
			              "actor_id": "actor_captain",
			              "actor_kind": "captain",
			              "kind": "actor",
			              "lifecycle": "active",
			            },
			            "conversation_id": "conversation_captain",
			            "created_at": "2030-01-01T00:00:00.000Z",
			            "dependencies": [
			              {
			                "kind": "tool_operation",
			                "operation_status": "finished",
			                "outcome": "success",
			                "tool_id": "tool:introspection.query",
			                "tool_invocation_id": "operation_legacy",
			              },
			            ],
			            "input_item": {
			              "accepted_client_command_id": "client_command_legacy",
			              "accepted_command_id": "command_legacy",
			              "artifact_refs": [],
			              "body": {
			                "kind": "text",
			                "max_chars": 25,
			                "omitted_chars": 0,
			                "text": "Read saved Introspection.",
			                "truncated": false,
			              },
			              "conversation_id": "conversation_captain",
			              "created_at": "2030-01-01T00:00:00.000Z",
			              "item_id": "item_input",
			              "item_kind": "user_input",
			              "item_ordinal": 1,
			            },
			            "input_item_id": "item_input",
			            "items": [
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_call",
			                "item_kind": "tool_call",
			                "item_ordinal": 2,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "success",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation completed successfully.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "success",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_result",
			                "item_kind": "tool_result",
			                "item_ordinal": 3,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "success",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation completed successfully.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "success",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			            ],
			            "ready_event_seq": 15,
			            "retry_captain_turn_id": "turn_legacy",
			            "retry_ordinal": 0,
			            "started_at": "2030-01-01T00:00:00.000Z",
			            "status": "queued",
			            "target_ref": {
			              "conversation_id": "conversation_captain",
			              "kind": "conversation_turn",
			              "session_id": "session_test",
			              "turn_id": "turn_legacy",
			            },
			            "turn_id": "turn_legacy",
			            "turn_ordinal": 1,
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "reopen_state": {
			          "blockers": [],
			          "can_release": false,
			          "first_runtime": false,
			          "new_conversation": false,
			          "notice_opening_pending": false,
			          "pending_ordinary_count": 0,
			          "queue_held": false,
			        },
			        "session_id": "session_test",
			        "status": "ok",
			        "target_ref": {
			          "conversation_id": "conversation_captain",
			          "kind": "conversation",
			          "session_id": "session_test",
			        },
			        "title": "",
			        "turn_interrupt": {
			          "available": true,
			          "expected_turn_id": "turn_legacy",
			        },
			      },
			      "statusCode": 200,
			    },
			    "operation": {
			      "body": {
			        "actions": [],
			        "content_refs": [],
			        "detail_kind": "tool",
			        "evidence_refs": [],
			        "launched_by": {
			          "label": "Captain · Turn 1",
			          "target": {
			            "kind": "captain",
			          },
			        },
			        "operation": {
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "operation_id": "operation_legacy",
			          "operation_kind": "tool",
			          "operation_status": "finished",
			          "outcome": "success",
			          "provenance_refs": [],
			          "summary": "Tool invocation completed successfully.",
			          "target_ref": {
			            "kind": "operation",
			            "operation_id": "operation_legacy",
			            "session_id": "session_test",
			          },
			          "terminal_at": "2030-01-01T00:00:00.000Z",
			          "title": "Tool invocation",
			          "tool_id": "tool:introspection.query",
			          "updated_at": "2030-01-01T00:00:00.000Z",
			          "view_boundary": {
			            "kind": "current_latest",
			          },
			        },
			        "parameters": [
			          {
			            "name": "filter",
			            "value": {
			              "operation_status": "finished",
			            },
			          },
			          {
			            "name": "view",
			            "value": "tools",
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "session_id": "session_test",
			        "status": "ok",
			        "summary": "Tool invocation completed successfully.",
			        "title": "Tool invocation",
			        "view": {
			          "content_ref_count": 0,
			          "generic": {
			            "content_ref_count": 0,
			            "has_detail": false,
			            "has_input": true,
			            "has_structured": true,
			            "input": {
			              "has_array_values": false,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": true,
			              "has_string_values": true,
			              "key_count": 2,
			              "key_limit": 8,
			              "keys": [
			                "filter",
			                "view",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "input_ref": "item_call",
			            "invocation_surface": "captain_agent_tool_call",
			            "operation_status": "finished",
			            "outcome": "success",
			            "renderer_hint": "generic",
			            "result_ok": true,
			            "result_ref": "item_result",
			            "result_summary": "Saved Introspection summary.",
			            "structured": {
			              "has_array_values": true,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": false,
			              "has_string_values": false,
			              "key_count": 1,
			              "key_limit": 8,
			              "keys": [
			                "records",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "structured_keys": [
			              "records",
			            ],
			            "structured_value": {
			              "records": [
			                {
			                  "ordinal": 0,
			                  "value": {
			                    "operation_id": "saved_old_operation",
			                  },
			                },
			              ],
			            },
			            "tool_detail_kind": "generic",
			            "tool_id": "tool:introspection.query",
			            "tool_invocation_id": "operation_legacy",
			            "ui_text_omitted": false,
			          },
			          "has_detail": false,
			          "has_input": true,
			          "has_structured": true,
			          "input": {
			            "has_array_values": false,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": true,
			            "has_string_values": true,
			            "key_count": 2,
			            "key_limit": 8,
			            "keys": [
			              "filter",
			              "view",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "input_ref": "item_call",
			          "introspection": {
			            "dataset_label": "Tools",
			            "filters": [
			              {
			                "field": "operation_status",
			                "value": "finished",
			              },
			            ],
			            "query_kind": "tools",
			            "result_summary": "Saved Introspection summary.",
			            "scope": "session",
			            "scope_label": "Session",
			          },
			          "invocation_surface": "captain_agent_tool_call",
			          "kind": "tool",
			          "operation_status": "finished",
			          "outcome": "success",
			          "renderer_hint": "generic",
			          "result_ok": true,
			          "result_ref": "item_result",
			          "result_summary": "Saved Introspection summary.",
			          "structured": {
			            "has_array_values": true,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": false,
			            "has_string_values": false,
			            "key_count": 1,
			            "key_limit": 8,
			            "keys": [
			              "records",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "structured_keys": [
			            "records",
			          ],
			          "structured_value": {
			            "records": [
			              {
			                "ordinal": 0,
			                "value": {
			                  "operation_id": "saved_old_operation",
			                },
			              },
			            ],
			          },
			          "tool_id": "tool:introspection.query",
			          "tool_invocation_id": "operation_legacy",
			          "ui_text_omitted": false,
			        },
			        "view_boundary": {
			          "kind": "current_latest",
			        },
			      },
			      "statusCode": 200,
			    },
			    "outcome": "success",
			    "shape": "records",
			  },
			  {
			    "conversation": {
			      "body": {
			        "conversation": {
			          "conversation_id": "conversation_captain",
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "model_selection": {
			            "control": {
			              "conversation_id": "conversation_captain",
			              "editable": false,
			              "inherited": {
			                "effort_source": "unavailable",
			                "model_id": null,
			                "provider_id": null,
			                "reasoning_effort": null,
			              },
			              "model_id": null,
			              "provider_id": null,
			              "reasoning_effort": null,
			              "revision": 0,
			              "session_id": "session_test",
			              "unavailable_reason": "Runtime model configuration is unavailable.",
			            },
			            "effort_source": "unavailable",
			            "model_id": null,
			            "provider_id": null,
			            "reasoning_effort": null,
			            "scope": "captain",
			            "source": "current_configuration",
			            "status": "unavailable",
			            "unavailable_reason": "Runtime model configuration is unavailable.",
			          },
			          "owner": {
			            "actor_id": "actor_captain",
			            "actor_kind": "captain",
			            "kind": "actor",
			            "lifecycle": "active",
			          },
			          "status": "open",
			          "target_ref": {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          "title": "",
			        },
			        "conversation_id": "conversation_captain",
			        "conversation_status": "open",
			        "has_more_queued_inputs": false,
			        "has_older_turns": false,
			        "input_capabilities": {
			          "clear": {
			            "available": true,
			          },
			          "edit": {
			            "available": false,
			            "reason": "queue_edit_unsupported",
			          },
			          "guide": {
			            "available": false,
			            "reason": "steer_runtime_unsupported",
			          },
			          "hold": {
			            "available": true,
			          },
			          "interrupt": {
			            "available": true,
			          },
			          "move": {
			            "available": false,
			            "reason": "queue_neighbor_stale",
			          },
			          "release": {
			            "available": true,
			          },
			          "retarget_as_queue": {
			            "available": false,
			            "reason": "steer_source_missing",
			          },
			          "run_now": {
			            "available": false,
			            "reason": "interrupt_runtime_unsupported",
			          },
			          "send": {
			            "available": true,
			          },
			        },
			        "kind": "conversation",
			        "limits": {
			          "item_preview_chars": 16384,
			          "queued_inputs": 40,
			          "turns": 40,
			        },
			        "pending_agent_messages": [],
			        "pending_input_requests": [],
			        "queued_inputs": [],
			        "read_model_hints": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_page",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "recent_turns": [
			          {
			            "actor": {
			              "actor_id": "actor_captain",
			              "actor_kind": "captain",
			              "kind": "actor",
			              "lifecycle": "active",
			            },
			            "conversation_id": "conversation_captain",
			            "created_at": "2030-01-01T00:00:00.000Z",
			            "dependencies": [
			              {
			                "kind": "tool_operation",
			                "operation_status": "finished",
			                "outcome": "failure",
			                "tool_id": "tool:introspection.query",
			                "tool_invocation_id": "operation_legacy",
			              },
			            ],
			            "input_item": {
			              "accepted_client_command_id": "client_command_legacy",
			              "accepted_command_id": "command_legacy",
			              "artifact_refs": [],
			              "body": {
			                "kind": "text",
			                "max_chars": 25,
			                "omitted_chars": 0,
			                "text": "Read saved Introspection.",
			                "truncated": false,
			              },
			              "conversation_id": "conversation_captain",
			              "created_at": "2030-01-01T00:00:00.000Z",
			              "item_id": "item_input",
			              "item_kind": "user_input",
			              "item_ordinal": 1,
			            },
			            "input_item_id": "item_input",
			            "items": [
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_call",
			                "item_kind": "tool_call",
			                "item_ordinal": 2,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "failure",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation failed.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "failure",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			              {
			                "artifact_refs": [],
			                "body": {
			                  "kind": "none",
			                },
			                "conversation_id": "conversation_captain",
			                "created_at": "2030-01-01T00:00:00.000Z",
			                "item_id": "item_result",
			                "item_kind": "tool_result",
			                "item_ordinal": 3,
			                "producer_turn_id": "turn_legacy",
			                "tool": {
			                  "detail_availability": "available",
			                  "operation": {
			                    "compact_target": "tools",
			                    "created_at": "2030-01-01T00:00:00.000Z",
			                    "operation_id": "operation_legacy",
			                    "operation_kind": "tool",
			                    "operation_status": "finished",
			                    "outcome": "failure",
			                    "provenance_refs": [
			                      {
			                        "actor_id": "actor_captain",
			                        "kind": "actor",
			                        "session_id": "session_test",
			                      },
			                    ],
			                    "summary": "Tool invocation failed.",
			                    "target_ref": {
			                      "kind": "operation",
			                      "operation_id": "operation_legacy",
			                      "session_id": "session_test",
			                    },
			                    "terminal_at": "2030-01-01T00:00:00.000Z",
			                    "title": "Tool invocation",
			                    "tool_id": "tool:introspection.query",
			                    "updated_at": "2030-01-01T00:00:00.000Z",
			                    "view_boundary": {
			                      "kind": "current_latest",
			                    },
			                  },
			                  "operation_ref": {
			                    "kind": "operation",
			                    "operation_id": "operation_legacy",
			                    "session_id": "session_test",
			                  },
			                  "operation_status": "finished",
			                  "outcome": "failure",
			                  "terminal_at": "2030-01-01T00:00:00.000Z",
			                  "tool_id": "tool:introspection.query",
			                  "tool_invocation_id": "operation_legacy",
			                },
			              },
			            ],
			            "ready_event_seq": 15,
			            "retry_captain_turn_id": "turn_legacy",
			            "retry_ordinal": 0,
			            "started_at": "2030-01-01T00:00:00.000Z",
			            "status": "queued",
			            "target_ref": {
			              "conversation_id": "conversation_captain",
			              "kind": "conversation_turn",
			              "session_id": "session_test",
			              "turn_id": "turn_legacy",
			            },
			            "turn_id": "turn_legacy",
			            "turn_ordinal": 1,
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "reopen_state": {
			          "blockers": [],
			          "can_release": false,
			          "first_runtime": false,
			          "new_conversation": false,
			          "notice_opening_pending": false,
			          "pending_ordinary_count": 0,
			          "queue_held": false,
			        },
			        "session_id": "session_test",
			        "status": "ok",
			        "target_ref": {
			          "conversation_id": "conversation_captain",
			          "kind": "conversation",
			          "session_id": "session_test",
			        },
			        "title": "",
			        "turn_interrupt": {
			          "available": true,
			          "expected_turn_id": "turn_legacy",
			        },
			      },
			      "statusCode": 200,
			    },
			    "operation": {
			      "body": {
			        "actions": [],
			        "content_refs": [],
			        "detail_kind": "tool",
			        "evidence_refs": [],
			        "launched_by": {
			          "label": "Captain · Turn 1",
			          "target": {
			            "kind": "captain",
			          },
			        },
			        "operation": {
			          "created_at": "2030-01-01T00:00:00.000Z",
			          "operation_id": "operation_legacy",
			          "operation_kind": "tool",
			          "operation_status": "finished",
			          "outcome": "failure",
			          "provenance_refs": [],
			          "summary": "Tool invocation failed.",
			          "target_ref": {
			            "kind": "operation",
			            "operation_id": "operation_legacy",
			            "session_id": "session_test",
			          },
			          "terminal_at": "2030-01-01T00:00:00.000Z",
			          "title": "Tool invocation",
			          "tool_id": "tool:introspection.query",
			          "updated_at": "2030-01-01T00:00:00.000Z",
			          "view_boundary": {
			            "kind": "current_latest",
			          },
			        },
			        "parameters": [
			          {
			            "name": "filter",
			            "value": {
			              "operation_status": "finished",
			            },
			          },
			          {
			            "name": "view",
			            "value": "tools",
			          },
			        ],
			        "related_refs": [
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation",
			            "session_id": "session_test",
			          },
			          {
			            "conversation_id": "conversation_captain",
			            "kind": "conversation_turn",
			            "session_id": "session_test",
			            "turn_id": "turn_legacy",
			          },
			        ],
			        "session_id": "session_test",
			        "status": "ok",
			        "summary": "Tool invocation failed.",
			        "title": "Tool invocation",
			        "view": {
			          "content_ref_count": 0,
			          "error": {
			            "code": "tool_input_invalid",
			            "message": "Invalid $.filter.operation_status in saved input.",
			          },
			          "generic": {
			            "content_ref_count": 0,
			            "error": {
			              "code": "tool_input_invalid",
			              "message": "Invalid $.filter.operation_status in saved input.",
			            },
			            "has_detail": false,
			            "has_input": true,
			            "has_structured": true,
			            "input": {
			              "has_array_values": false,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": true,
			              "has_string_values": true,
			              "key_count": 2,
			              "key_limit": 8,
			              "keys": [
			                "filter",
			                "view",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "input_ref": "item_call",
			            "invocation_surface": "captain_agent_tool_call",
			            "operation_status": "finished",
			            "outcome": "failure",
			            "renderer_hint": "generic",
			            "result_ok": false,
			            "result_ref": "item_result",
			            "result_summary": "Saved Introspection summary.",
			            "structured": {
			              "has_array_values": true,
			              "has_boolean_values": false,
			              "has_null_values": false,
			              "has_number_values": false,
			              "has_object_values": false,
			              "has_string_values": false,
			              "key_count": 1,
			              "key_limit": 8,
			              "keys": [
			                "records",
			              ],
			              "keys_truncated": false,
			              "value_kind": "object",
			            },
			            "structured_keys": [
			              "records",
			            ],
			            "structured_value": {
			              "records": [
			                {
			                  "ordinal": 0,
			                  "value": {
			                    "operation_id": "saved_old_operation",
			                  },
			                },
			              ],
			            },
			            "tool_detail_kind": "generic",
			            "tool_id": "tool:introspection.query",
			            "tool_invocation_id": "operation_legacy",
			            "ui_text_omitted": false,
			          },
			          "has_detail": false,
			          "has_input": true,
			          "has_structured": true,
			          "input": {
			            "has_array_values": false,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": true,
			            "has_string_values": true,
			            "key_count": 2,
			            "key_limit": 8,
			            "keys": [
			              "filter",
			              "view",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "input_ref": "item_call",
			          "introspection": {
			            "dataset_label": "Tools",
			            "filters": [
			              {
			                "field": "operation_status",
			                "value": "finished",
			              },
			            ],
			            "query_kind": "tools",
			            "result_summary": "Saved Introspection summary.",
			            "scope": "session",
			            "scope_label": "Session",
			            "validation": {
			              "code": "tool_input_invalid",
			              "message": "Invalid $.filter.operation_status in saved input.",
			              "path": "$.filter.operation_status",
			              "status": "invalid",
			            },
			          },
			          "invocation_surface": "captain_agent_tool_call",
			          "kind": "tool",
			          "operation_status": "finished",
			          "outcome": "failure",
			          "renderer_hint": "generic",
			          "result_ok": false,
			          "result_ref": "item_result",
			          "result_summary": "Saved Introspection summary.",
			          "structured": {
			            "has_array_values": true,
			            "has_boolean_values": false,
			            "has_null_values": false,
			            "has_number_values": false,
			            "has_object_values": false,
			            "has_string_values": false,
			            "key_count": 1,
			            "key_limit": 8,
			            "keys": [
			              "records",
			            ],
			            "keys_truncated": false,
			            "value_kind": "object",
			          },
			          "structured_keys": [
			            "records",
			          ],
			          "structured_value": {
			            "records": [
			              {
			                "ordinal": 0,
			                "value": {
			                  "operation_id": "saved_old_operation",
			                },
			              },
			            ],
			          },
			          "tool_id": "tool:introspection.query",
			          "tool_invocation_id": "operation_legacy",
			          "ui_text_omitted": false,
			        },
			        "view_boundary": {
			          "kind": "current_latest",
			        },
			      },
			      "statusCode": 200,
			    },
			    "outcome": "failure",
			    "shape": "records",
			  },
			]
		`);
	});
});

async function legacyResponses(structured: JsonValue, outcome: "success" | "failure") {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: AT });
	admitConversationTurn(db, { commandId: "command_legacy", itemId: "item_input", turnId: "turn_legacy", text: "Read saved Introspection.", at: AT });
	startTurn(db, "turn_legacy", AT);
	startModelCall(db, { model_call_id: "model_legacy", turn_id: "turn_legacy", provider_id: "fixture", model_id: "deterministic", created_at: AT });
	const input = { view: "tools", filter: { operation_status: "finished" } };
	completeModelCall(db, {
		model_call_id: "model_legacy",
		responses: [{ item_id: "item_call", item_kind: "tool_call", json_body: { model_tool_call_id: "call_legacy", tool_id: "tool:introspection.query", arguments_json: input } }],
		terminal_at: AT,
	});
	startToolInvocation(db, { tool_invocation_id: "operation_legacy", tool_id: "tool:introspection.query", source: { model_call_id: "model_legacy", tool_call_item_id: "item_call" }, created_at: AT });
	const error = outcome === "failure" ? { code: "tool_input_invalid", message: "Invalid $.filter.operation_status in saved input." } : undefined;
	// Current tools cannot produce these old result shapes. Supply the saved
	// normalized envelope directly, bypassing only tool execution/encoding.
	completeToolInvocation(db, {
		tool_invocation_id: "operation_legacy", outcome, error, terminal_at: AT,
		prepared_result_item: {
			item_id: "item_result", conversation_id: "conversation_captain", producer_turn_id: "turn_legacy", item_kind: "tool_result",
			json_body: { tool_invocation_id: "operation_legacy", ok: outcome === "success", payload_kind: "tool_result", render_profile: "toolResult", payload: { summary: "Saved Introspection summary.", structured }, error: error ?? null },
		},
	});
	const context = { db, sessionId: db.session.session_id, projectRoot: db.session.project_root, now: () => AT } as AppServerContext;
	const router = createAppServerHttpReadRouter(context);
	const read = async (path: string) => {
		const response = await router.handle({ method: "GET", path });
		return { statusCode: response.statusCode, body: JSON.parse(response.body) };
	};
	return {
		operation: await read("/sessions/session_test/operations/operation_legacy"),
		conversation: await read("/sessions/session_test/conversations/conversation_captain"),
	};
}
