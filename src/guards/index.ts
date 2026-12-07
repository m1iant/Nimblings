import {
  isJsonSafe,
  jsonValueKind,
  validateJsonSchemaLite,
  type GuardCheckResult,
  type GuardChecker,
  type GuardExpression,
  type GuardInputSelector,
  type GuardTypedView,
  type JsonValue,
} from '../core'
import type { GraphIncomingContract } from '../graph'

export type {
  GuardCheckResult,
  GuardChecker,
  GuardExpression,
  GuardInputSelector,
  GuardTypedView,
  InputGuardConfig,
  OutputGuardConfig,
} from '../core'

type GuardRuntimeInput = {
  sourceNodeId?: string
  edgeId?: string
  inputName?: string
  nodeResultId?: string
  /** Readable text of the result; text checkers (regex, enum, json_parse, ...) look at this. */
  text: string
  /** The stored result value for typescript_guard `ctx.inputs[name].value`. */
  value?: JsonValue
}

export type GuardRuntimeContext = {
  controlHandoffText?: string
  /** The Control predecessor's result value for typescript_guard `ctx.handoff`. */
  controlHandoffValue?: JsonValue
  dataInputs: GuardRuntimeInput[]
}

export type TypeScriptGuardCheckerExecutor = (
  checker: Extract<GuardChecker, { kind: 'typescript_guard' }>,
  context: GuardRuntimeContext,
) => Promise<GuardCheckResult>

export type GuardRunner = {
  evaluateIncomingContract(input: {
    contract: GraphIncomingContract
    context: GuardRuntimeContext
  }): GuardCheckResult
  evaluateExpressionAsync(input: {
    expression: GuardExpression
    context: GuardRuntimeContext
    executeTypeScriptGuard?: TypeScriptGuardCheckerExecutor
  }): Promise<GuardCheckResult>
}

type SelectedGuardInput = GuardRuntimeInput & {
  selector: GuardInputSelector
}

export function createGuardRunner(): GuardRunner {
  return {
    evaluateIncomingContract(input) {
      return evaluateIncomingContract(input.contract, input.context)
    },
    evaluateExpressionAsync(input) {
      return evaluateExpressionAsync(input.expression, input.context, input.executeTypeScriptGuard)
    },
  }
}

function evaluateIncomingContract(
  contract: GraphIncomingContract,
  context: GuardRuntimeContext,
): GuardCheckResult {
  if (contract.kind === 'none') return ok()
  if (context.dataInputs.length === 0) {
    throw new Error('Incoming contract requires Handoff Text, but no data input is available.')
  }

  const typedViews: GuardTypedView[] = []
  for (const input of context.dataInputs) {
    const selector: GuardInputSelector = input.inputName
      ? { kind: 'data_input', input_name: input.inputName }
      : input.sourceNodeId
        ? { kind: 'data_input', source_node_id: input.sourceNodeId }
        : { kind: 'control_handoff' }
    const selected: SelectedGuardInput = { ...input, selector }
    const checked = evaluateIncomingContractForInput(contract, selected)
    if (!checked.ok) return checked
    typedViews.push(...(checked.typed_views ?? []))
  }

  return ok(typedViews)
}

function evaluateIncomingContractForInput(
  contract: GraphIncomingContract,
  input: SelectedGuardInput,
): GuardCheckResult {
  if (contract.kind === 'plain_text') {
    if (contract.required === true && input.text.length === 0) {
      return fail({
        reason: 'Expected non-empty plain text Handoff Text.',
        expected: 'non-empty text',
        actual: input.text,
        failingInput: input,
      })
    }
    if (contract.max_chars !== undefined && input.text.length > contract.max_chars) {
      return fail({
        reason: `Expected Handoff Text to be at most ${contract.max_chars} characters.`,
        expected: contract.max_chars,
        actual: input.text.length,
        failingInput: input,
      })
    }
    return ok()
  }

  if (contract.kind === 'enum') {
    return evaluateEnumText({
      text: input.text,
      values: contract.values,
      trim: true,
      caseInsensitive: contract.case_insensitive ?? true,
      exposeAs: viewName(undefined, input),
      selector: input.selector,
      failingInput: input,
    })
  }

  if (contract.kind === 'json') {
    const parsed = parseJsonSafe(input.text)
    if (!parsed.ok) {
      return fail({
        reason: parsed.reason,
        actual: input.text,
        failingInput: input,
      })
    }
    const schemaFailure = contract.schema !== undefined
      ? validateJsonSchemaLite(parsed.value, contract.schema)
      : null
    if (schemaFailure) {
      return fail({
        reason: schemaFailure,
        actual: parsed.value,
        failingInput: input,
      })
    }
    return ok([
      {
        name: viewName(undefined, input),
        value_kind: 'json',
        value: parsed.value,
        source_input: input.selector,
      },
    ])
  }

  if (contract.kind === 'regex') {
    return evaluateRegexText({
      text: input.text,
      pattern: contract.pattern,
      exposeAs: viewName(undefined, input),
      selector: input.selector,
      failingInput: input,
    })
  }

  throw new Error(`Unsupported incoming_contract kind ${(contract as { kind?: string }).kind ?? '<missing>'}.`)
}

async function evaluateExpressionAsync(
  expression: GuardExpression,
  context: GuardRuntimeContext,
  executeTypeScriptGuard: TypeScriptGuardCheckerExecutor | undefined,
): Promise<GuardCheckResult> {
  if (expression.kind === 'check') return evaluateCheckerAsync(expression.checker, context, executeTypeScriptGuard)

  if (expression.kind === 'all') {
    const typedViews: GuardTypedView[] = []
    for (const item of expression.items) {
      const result = await evaluateExpressionAsync(item, context, executeTypeScriptGuard)
      if (!result.ok) return result
      typedViews.push(...(result.typed_views ?? []))
    }
    return ok(typedViews)
  }

  if (expression.kind === 'any') {
    const failures: string[] = []
    for (const item of expression.items) {
      const result = await evaluateExpressionAsync(item, context, executeTypeScriptGuard)
      if (result.ok) return result
      failures.push(result.reason ?? 'A nested Guard rejected the input without a reason.')
    }
    return fail({
      reason: failures.join('; ') || 'No guard expression branch passed.',
    })
  }

  const result = await evaluateExpressionAsync(expression.item, context, executeTypeScriptGuard)
  if (result.ok) {
    return fail({
      reason: 'Guard not-expression expected the nested expression to fail.',
    })
  }
  return ok()
}

async function evaluateCheckerAsync(
  checker: GuardChecker,
  context: GuardRuntimeContext,
  executeTypeScriptGuard: TypeScriptGuardCheckerExecutor | undefined,
): Promise<GuardCheckResult> {
  if (checker.kind !== 'typescript_guard') return evaluateChecker(checker, context)
  if (!executeTypeScriptGuard) {
    throw new Error('typescript_guard checker needs a TypeScript execution boundary.')
  }
  return executeTypeScriptGuard(checker, context)
}

function evaluateChecker(
  checker: Exclude<GuardChecker, { kind: 'typescript_guard' }>,
  context: GuardRuntimeContext,
): GuardCheckResult {
  const selected = resolveInput(checker.input, context)

  if (checker.kind === 'json_parse') {
    const parsed = parseJsonSafe(selected.text)
    if (!parsed.ok) {
      return fail({
        reason: parsed.reason,
        actual: selected.text,
        failingInput: selected,
      })
    }
    return ok([
      {
        name: viewName(checker.expose_as, selected),
        value_kind: 'json',
        value: parsed.value,
        source_input: checker.input,
      },
    ])
  }

  if (checker.kind === 'json_schema') {
    const parsed = parseJsonSafe(selected.text)
    if (!parsed.ok) {
      return fail({
        reason: parsed.reason,
        actual: selected.text,
        failingInput: selected,
      })
    }
    const schemaFailure = validateJsonSchemaLite(parsed.value, checker.schema)
    if (schemaFailure) {
      return fail({
        reason: schemaFailure,
        actual: parsed.value,
        failingInput: selected,
      })
    }
    return ok([
      {
        name: viewName(checker.expose_as, selected),
        value_kind: 'json',
        value: parsed.value,
        source_input: checker.input,
      },
    ])
  }

  if (checker.kind === 'not_null') {
    const value = parseJsonSafe(selected.text)
    if (selected.text.length === 0 || (value.ok && value.value === null)) {
      return fail({
        reason: 'Expected a non-null input value.',
        actual: value.ok ? value.value : selected.text,
        failingInput: selected,
      })
    }
    return ok()
  }

  if (checker.kind === 'type') {
    const value = parseJsonSafe(selected.text)
    const actual = value.ok ? value.value : selected.text
    if (jsonValueKind(actual) !== checker.expected) {
      return fail({
        reason: `Expected ${checker.expected}, received ${jsonValueKind(actual)}.`,
        expected: checker.expected,
        actual,
        failingInput: selected,
      })
    }
    return ok()
  }

  if (checker.kind === 'regex') {
    return evaluateRegexText({
      text: selected.text,
      pattern: checker.pattern,
      flags: checker.flags,
      exposeAs: viewName(checker.expose_as, selected),
      selector: checker.input,
      failingInput: selected,
    })
  }

  return evaluateEnumText({
    text: selected.text,
    values: checker.values,
    trim: checker.trim ?? true,
    caseInsensitive: checker.case_insensitive ?? true,
    exposeAs: viewName(checker.expose_as, selected),
    selector: checker.input,
    failingInput: selected,
  })
}

function resolveInput(
  selector: GuardInputSelector,
  context: GuardRuntimeContext,
): SelectedGuardInput {
  if (selector.kind === 'control_handoff') {
    if (context.controlHandoffText === undefined) {
      throw new Error('Guard selector control_handoff had no Handoff Text in this context.')
    }
    return { text: context.controlHandoffText, selector }
  }
  const matches = 'input_name' in selector
    ? context.dataInputs.filter(input => input.inputName === selector.input_name)
    : context.dataInputs.filter(input => input.sourceNodeId === selector.source_node_id)
  if (matches.length !== 1) {
    const expected = 'input_name' in selector
      ? `one data input named ${selector.input_name}`
      : `one data input from ${selector.source_node_id}`
    throw new Error(`Expected ${expected}, found ${matches.length}.`)
  }
  return { ...matches[0], selector }
}

function evaluateEnumText(input: {
  text: string
  values: string[]
  trim: boolean
  caseInsensitive: boolean
  exposeAs: string
  selector: GuardInputSelector
  failingInput: SelectedGuardInput
}): GuardCheckResult {
  const actual = input.trim ? input.text.trim() : input.text
  const normalizedActual = input.caseInsensitive ? actual.toLowerCase() : actual
  const normalized = input.values.find(value => {
    const normalized = input.caseInsensitive ? value.toLowerCase() : value
    return normalized === normalizedActual
  })

  if (normalized === undefined) {
    return fail({
      reason: `Expected one of ${input.values.join(', ')}.`,
      expected: input.values,
      actual: input.text,
      failingInput: input.failingInput,
    })
  }

  return ok([
    {
      name: input.exposeAs,
      value_kind: 'enum',
      value: normalized,
      source_input: input.selector,
    },
  ])
}

function evaluateRegexText(input: {
  text: string
  pattern: string
  flags?: string
  exposeAs: string
  selector: GuardInputSelector
  failingInput: SelectedGuardInput
}): GuardCheckResult {
  const regex = new RegExp(input.pattern, input.flags)

  const match = input.text.match(regex)
  if (!match) {
    return fail({
      reason: `Expected input to match the pattern ${input.pattern}${input.flags ? ` with flags ${input.flags}` : ''}.`,
      expected: input.pattern,
      actual: input.text,
      failingInput: input.failingInput,
    })
  }

  const matchValue: JsonValue = {
    full_match: match[0],
    groups: match.slice(1),
    named_groups: Object.fromEntries(Object.entries(match.groups ?? {})),
  }
  return ok([
    {
      name: input.exposeAs,
      value_kind: 'regex_match',
      value: matchValue,
      source_input: input.selector,
    },
  ])
}

function parseJsonSafe(text: string): { ok: true; value: JsonValue } | { ok: false; reason: string } {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isJsonSafe(parsed)) return { ok: false, reason: 'Parsed JSON is not JSON-safe.' }
    return { ok: true, value: parsed }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}

function ok(typedViews: GuardTypedView[] = []): GuardCheckResult {
  return typedViews.length > 0 ? { ok: true, typed_views: typedViews } : { ok: true }
}

function fail(input: {
  reason: string
  expected?: JsonValue
  actual?: JsonValue
  failingInput?: SelectedGuardInput
}): GuardCheckResult {
  return {
    ok: false,
    reason: input.reason,
    expected: input.expected,
    actual: input.actual,
    failing_input: input.failingInput ? failingInputRef(input.failingInput) : undefined,
  }
}

function viewName(exposeAs: string | undefined, input: SelectedGuardInput): string {
  return exposeAs ?? input.inputName ?? input.sourceNodeId ?? 'control_handoff'
}

function failingInputRef(input: SelectedGuardInput): NonNullable<GuardCheckResult['failing_input']> {
  return {
    input_name: input.inputName,
    source_node_id: input.sourceNodeId,
    edge_id: input.edgeId,
  }
}
