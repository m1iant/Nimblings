import { z } from "zod"

import { jsonValueSchema, type JsonValue } from "../util/jsonValue"

export type GuardInputSelector =
  | { kind: "control_handoff" }
  | { kind: "data_input"; input_name: string }
  | { kind: "data_input"; source_node_id: string }

export type JsonSchemaLite = JsonValue

export type GuardChecker =
  | { kind: "json_parse"; input: GuardInputSelector; expose_as?: string }
  | { kind: "json_schema"; input: GuardInputSelector; schema: JsonSchemaLite; expose_as?: string }
  | { kind: "not_null"; input: GuardInputSelector }
  | { kind: "type"; input: GuardInputSelector; expected: "string" | "number" | "boolean" | "object" | "array" }
  | { kind: "regex"; input: GuardInputSelector; pattern: string; flags?: string; expose_as?: string }
  | { kind: "enum"; input: GuardInputSelector; values: string[]; trim?: boolean; case_insensitive?: boolean; expose_as?: string }
  | { kind: "typescript_guard"; code: string; timeout_ms?: number }

export type GuardExpression =
  | { kind: "check"; checker: GuardChecker }
  | { kind: "all"; items: GuardExpression[] }
  | { kind: "any"; items: GuardExpression[] }
  | { kind: "not"; item: GuardExpression }

export type GuardTypedView = {
  name: string
  value_kind: "json" | "enum" | "regex_match"
  value: JsonValue
  source_input: GuardInputSelector
}

export type GuardCheckResult = {
  ok: boolean
  reason?: string
  expected?: JsonValue
  actual?: JsonValue
  normalized_value?: JsonValue
  typed_views?: GuardTypedView[]
  repair_hint?: string
  failing_input?: {
    input_name?: string
    source_node_id?: string
    edge_id?: string
  }
}

export type InputGuardConfig = {
  expression: GuardExpression
  max_repair_attempts?: number
}

export type OutputGuardConfig = {
  expression: GuardExpression
  max_repair_attempts?: number
}

export const guardInputSelectorSchema: z.ZodType<GuardInputSelector> = z.union([
  z
    .object({
      kind: z.literal("control_handoff"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("data_input"),
      input_name: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("data_input"),
      source_node_id: z.string().min(1),
    })
    .strict(),
])

export const guardCheckerSchema: z.ZodType<GuardChecker> = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("json_parse"),
      input: guardInputSelectorSchema,
      expose_as: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("json_schema"),
      input: guardInputSelectorSchema,
      schema: jsonValueSchema,
      expose_as: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("not_null"),
      input: guardInputSelectorSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("type"),
      input: guardInputSelectorSchema,
      expected: z.enum(["string", "number", "boolean", "object", "array"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("regex"),
      input: guardInputSelectorSchema,
      pattern: z.string().min(1),
      flags: z.string().optional(),
      expose_as: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("enum"),
      input: guardInputSelectorSchema,
      values: z.array(z.string()).min(1),
      trim: z.boolean().optional(),
      case_insensitive: z.boolean().optional(),
      expose_as: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("typescript_guard"),
      code: z.string().min(1),
      timeout_ms: z.number().int().positive().optional(),
    })
    .strict(),
])

export const guardExpressionSchema: z.ZodType<GuardExpression> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("check"),
        checker: guardCheckerSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("all"),
        items: z.array(guardExpressionSchema).min(1),
      })
      .strict(),
    z
      .object({
        kind: z.literal("any"),
        items: z.array(guardExpressionSchema).min(1),
      })
      .strict(),
    z
      .object({
        kind: z.literal("not"),
        item: guardExpressionSchema,
      })
      .strict(),
  ]),
)

export const guardTypedViewSchema: z.ZodType<GuardTypedView> = z
  .object({
    name: z.string().min(1),
    value_kind: z.enum(["json", "enum", "regex_match"]),
    value: jsonValueSchema,
    source_input: guardInputSelectorSchema,
  })
  .strict()

export const guardCheckResultSchema: z.ZodType<GuardCheckResult> = z
  .object({
    ok: z.boolean(),
    reason: z.string().min(1).optional(),
    expected: jsonValueSchema.optional(),
    actual: jsonValueSchema.optional(),
    normalized_value: jsonValueSchema.optional(),
    typed_views: z.array(guardTypedViewSchema).optional(),
    repair_hint: z.string().min(1).optional(),
    failing_input: z
      .object({
        input_name: z.string().min(1).optional(),
        source_node_id: z.string().min(1).optional(),
        edge_id: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export const inputGuardConfigSchema: z.ZodType<InputGuardConfig> = z
  .object({
    expression: guardExpressionSchema,
    max_repair_attempts: z.number().int().nonnegative().optional(),
  })
  .strict()

export const outputGuardConfigSchema: z.ZodType<OutputGuardConfig> = z
  .object({
    expression: guardExpressionSchema,
    max_repair_attempts: z.number().int().nonnegative().optional(),
  })
  .strict()
