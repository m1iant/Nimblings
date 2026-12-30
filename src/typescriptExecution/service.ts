import { guardCheckResultSchema, isJsonSafe, withoutClosingPeriod } from "../core";
import { preflightAndCompileTypeScript } from "./preflight";
import { ChildProcessTypeScriptRunner } from "./runner/childRunner";
import {
	type RunTypeScriptInput,
	type TypeScriptNodeExecutionOutcome,
	type TypeScriptDecisionExecutionOutcome,
	type TypeScriptDiagnostic,
	type TypeScriptExecutionKind,
	type TypeScriptExecutionResponse,
	type TypeScriptExecutionService,
	type TypeScriptFailedOutcome,
	type TypeScriptGuardExecutionOutcome,
	type TypeScriptRunner,
	type TypeScriptSubgraphPrepareOutcome,
	type TypeScriptSubgraphReceiveOutcome,
} from "./types";


export const DEFAULT_TYPESCRIPT_TIMEOUT_MS: Record<TypeScriptExecutionKind, number> = {
  node: 10_000,
  decision: 2_000,
  guard: 2_000,
  subgraph_prepare: 5_000,
  subgraph_receive: 5_000,
}


export function createTypeScriptExecutionService(input: { runner?: TypeScriptRunner } = {}): TypeScriptExecutionService {
  const runner = input.runner ?? new ChildProcessTypeScriptRunner()

  return {
    runTypeScriptNode(request) {
      return runTypeScriptNode(runner, request)
    },
    runTypeScriptDecision(request) {
      return runTypeScriptDecision(runner, request)
    },
    runTypeScriptGuard(request) {
      return runTypeScriptGuard(runner, request)
    },
    runSubgraphPrepare(request) {
      return runSubgraphPrepare(runner, request)
    },
    runSubgraphReceive(request) {
      return runSubgraphReceive(runner, request)
    },
  }
}

async function runTypeScriptNode(
  runner: TypeScriptRunner,
  input: RunTypeScriptInput,
): Promise<TypeScriptNodeExecutionOutcome> {
  const executed = await executeTypeScript(runner, 'node', input)

  if (executed.status !== 'completed') {
    return failedOutcome(input.operationRef, executed)
  }

  if (typeof executed.result !== 'string') {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_NODE_RETURN_NOT_STRING',
      'TypeScriptNode must return string Handoff Text.')
  }

  return {
    kind: 'succeeded',
    operationRef: input.operationRef,
    resultText: executed.result,
    requestedVariableWrites: executed.requested_variable_writes ?? [],
    diagnostics: executed.diagnostics,
    logs: executed.logs,
  }
}

async function runTypeScriptDecision(
  runner: TypeScriptRunner,
  input: RunTypeScriptInput,
): Promise<TypeScriptDecisionExecutionOutcome> {
  const executed = await executeTypeScript(runner, 'decision', input)

  if (executed.status !== 'completed') {
    return failedOutcome(input.operationRef, executed)
  }

  if (typeof executed.result !== 'string' && typeof executed.result !== 'boolean') {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_DECISION_RETURN_INVALID',
      'DecisionNode TypeScript must return a string case key or boolean.')
  }

  if ((executed.requested_variable_writes ?? []).length > 0) {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_DECISION_WRITE_REJECTED',
      'DecisionNode TypeScript is read-only and cannot request variable writes.')
  }

  return {
    kind: 'succeeded',
    operationRef: input.operationRef,
    value: executed.result,
    diagnostics: executed.diagnostics,
    logs: executed.logs,
  }
}

async function runTypeScriptGuard(
  runner: TypeScriptRunner,
  input: RunTypeScriptInput,
): Promise<TypeScriptGuardExecutionOutcome> {
  const executed = await executeTypeScript(runner, 'guard', input)

  if (executed.status !== 'completed') {
    return failedOutcome(input.operationRef, executed)
  }

  if ((executed.requested_variable_writes ?? []).length > 0) {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_GUARD_WRITE_REJECTED',
      'TypeScript Guard is read-only and cannot request variable writes.')
  }

  if (typeof executed.result === 'boolean') {
    return {
      kind: 'succeeded',
      operationRef: input.operationRef,
      result: executed.result
        ? { ok: true }
        : { ok: false, reason: 'TypeScript guard returned false.' },
      diagnostics: executed.diagnostics,
      logs: executed.logs,
    }
  }

  const parsed = guardCheckResultSchema.safeParse(executed.result)
  if (!parsed.success) {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_GUARD_RETURN_INVALID',
      'TypeScript Guard must return boolean or GuardCheckResult.')
  }

  return {
    kind: 'succeeded',
    operationRef: input.operationRef,
    result: parsed.data,
    diagnostics: executed.diagnostics,
    logs: executed.logs,
  }
}

async function runSubgraphPrepare(
  runner: TypeScriptRunner,
  input: RunTypeScriptInput,
): Promise<TypeScriptSubgraphPrepareOutcome> {
  const executed = await executeTypeScript(runner, 'subgraph_prepare', input)
  if (executed.status !== 'completed') {
    return failedOutcome(input.operationRef, executed)
  }
  if ((executed.requested_variable_writes ?? []).length > 0) {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_SUBGRAPH_PREPARE_WRITE_REJECTED',
      'GraphCall prepare is read-only and cannot write parent Graph Variables.')
  }
  if (!executed.result || typeof executed.result !== 'object' || Array.isArray(executed.result)) {
    return invalidOutcome(input.operationRef, executed,
      'TYPESCRIPT_SUBGRAPH_PREPARE_RETURN_INVALID',
      'GraphCall prepare must return a plain JSON object mapping subgraph variable names to values.')
  }
  return {
    kind: 'succeeded',
    operationRef: input.operationRef,
    initialVariables: executed.result,
    diagnostics: executed.diagnostics,
    logs: executed.logs,
  }
}

async function runSubgraphReceive(
  runner: TypeScriptRunner,
  input: RunTypeScriptInput,
): Promise<TypeScriptSubgraphReceiveOutcome> {
  const executed = await executeTypeScript(runner, 'subgraph_receive', input)
  if (executed.status !== 'completed') {
    return failedOutcome(input.operationRef, executed)
  }
  return {
    kind: 'succeeded',
    operationRef: input.operationRef,
    resultValue: executed.result,
    requestedVariableWrites: executed.requested_variable_writes ?? [],
    diagnostics: executed.diagnostics,
    logs: executed.logs,
  }
}

function invalidOutcome(
  operationRef: RunTypeScriptInput['operationRef'],
  executed: Extract<TypeScriptExecutionResponse, { status: 'completed' }>,
  code: string,
  message: string,
): TypeScriptFailedOutcome {
  return {
    kind: 'failed',
    operationRef,
    outcome: 'invalid',
    operationStatus: 'finished',
    diagnostics: [...executed.diagnostics, { code, severity: 'error', message }],
    logs: executed.logs,
  }
}

async function executeTypeScript(
  runner: TypeScriptRunner,
  kind: TypeScriptExecutionKind,
  input: RunTypeScriptInput,
): Promise<TypeScriptExecutionResponse> {
  const compiled = preflightAndCompileTypeScript({
    kind,
    code: input.code,
    bindings: input.compileBindings,
  })
  if (!compiled.ok) {
    return {
      status: 'failed',
      error: { message: 'TypeScript preflight failed.' },
      logs: [],
      diagnostics: compiled.diagnostics,
    }
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TYPESCRIPT_TIMEOUT_MS[kind]
  const response = await runner.execute({
    kind,
    compiled_code: compiled.compiledCode,
    timeout_ms: timeoutMs,
    ctx: {
      handoffText: input.handoffText,
      handoff: input.handoffValue,
      inputs: input.inputs ?? {},
      variables: input.variableSnapshot ?? {},
    },
  }, input.cancellation)
  return explainRunFailure(validateRunnerResponse(response), kind, timeoutMs)
}

const KIND_NAME: Record<TypeScriptExecutionKind, string> = {
  node: 'TypeScriptNode',
  decision: 'DecisionNode',
  guard: 'typescript_guard',
  subgraph_prepare: 'GraphCall.prepare',
  subgraph_receive: 'GraphCall.receive',
}

/** Reading a field of something that is not there. */
const MISSING_VALUE = /Cannot read propert(y|ies) of (undefined|null)|(undefined|null) is not (an object|a function|iterable)|Cannot convert undefined or null/
/** Using a value as something it is not (a result object as a string). */
const WRONG_TYPE = /is not a function/
/** Looping over something that is not a list: a missing field or a value of another type. */
const NOT_A_LIST = /is not iterable/

/**
 * A failure while the code runs says what usually causes it and what to change,
 * so whoever wrote the code can fix it from the message alone.
 */
function explainRunFailure(
  response: TypeScriptExecutionResponse,
  kind: TypeScriptExecutionKind,
  timeoutMs: number,
): TypeScriptExecutionResponse {
  if (response.status === 'completed' || !response.diagnostics?.length) return response
  const explain = (diagnostic: TypeScriptDiagnostic): TypeScriptDiagnostic => {
    if (diagnostic.code === 'TYPESCRIPT_TIMEOUT')
      return { ...diagnostic, message: `${KIND_NAME[kind]} code ran longer than its limit of ${timeoutMs} ms and was stopped. This is usually a loop that never ends. The code only works out values from what its edges hand it and the Graph Variables; leave long work to a ShellNode or an AINode` }
    if (diagnostic.code === 'TYPESCRIPT_RUNTIME_ERROR' && MISSING_VALUE.test(diagnostic.message))
      return { ...diagnostic, message: `${withoutClosingPeriod(diagnostic.message)}. A value the code reads is missing: ctx.handoff is undefined when nothing is handed over (after a StartNode, or from a step without a result), ctx.inputs holds this visit's incoming execution results under their input names (default: source node ID), and a Graph Variable is undefined until it is set unless it has an initial value. Check a value before reading its fields` }
    if (diagnostic.code === 'TYPESCRIPT_RUNTIME_ERROR' && NOT_A_LIST.test(diagnostic.message))
      return { ...diagnostic, message: `${withoutClosingPeriod(diagnostic.message)}. The value the code loops over is missing or is not a list: check the field exists and holds an array before looping (a variable is undefined until it is set; ctx.handoff after an AINode, ShellNode or ToolNode is an object {text, data})` }
    if (diagnostic.code === 'TYPESCRIPT_RUNTIME_ERROR' && WRONG_TYPE.test(diagnostic.message))
      return { ...diagnostic, message: `${withoutClosingPeriod(diagnostic.message)}. The value is not of the type the code expects, or the field it reads does not exist: ctx.handoff is the whole result of the step before (an object {text, data} after an AINode, ShellNode or ToolNode; the string it returned after a TypeScriptNode), and ctx.handoffText is its text` }
    return diagnostic
  }
  const diagnostics = response.diagnostics.map(explain)
  return { ...response, error: { ...response.error, message: diagnostics[0]?.message ?? response.error.message }, diagnostics }
}

function validateRunnerResponse(response: TypeScriptExecutionResponse): TypeScriptExecutionResponse {
  if (response.status !== 'completed') return response

  const diagnostics: TypeScriptDiagnostic[] = []
  if (!isJsonSafe(response.result)) {
    diagnostics.push({
      code: 'TYPESCRIPT_RESULT_NOT_JSON_SAFE',
      severity: 'error',
      message: 'TypeScript runner returned a result that is not JSON-safe.',
    })
  }

  for (const [index, write] of (response.requested_variable_writes ?? []).entries()) {
    if (!write || typeof write.name !== 'string' || write.name.trim().length === 0) {
      diagnostics.push({
        code: 'TYPESCRIPT_VARIABLE_WRITE_NAME_INVALID',
        severity: 'error',
        message: `TypeScript runner returned variable write ${index} without a non-empty name.`,
      })
      continue
    }
    if (!isJsonSafe(write.value)) {
      diagnostics.push({
        code: 'TYPESCRIPT_VARIABLE_WRITE_VALUE_NOT_JSON_SAFE',
        severity: 'error',
        message: `TypeScript runner returned a non JSON-safe value for variable write ${write.name}.`,
      })
    }
  }

  if (diagnostics.length === 0) return response
  return {
    status: 'failed',
    error: { message: 'TypeScript runner response failed parent validation.' },
    logs: response.logs,
    diagnostics,
  }
}

function failedOutcome<TOperationRef>(
  operationRef: TOperationRef,
  response: Extract<TypeScriptExecutionResponse, { status: 'failed' | 'timeout' | 'crashed' }>,
): {
  kind: 'failed'
  operationRef: TOperationRef
  diagnostics: TypeScriptDiagnostic[]
  logs: NonNullable<typeof response.logs>
  outcome: 'failure' | 'denied' | 'invalid'
  operationStatus: 'finished' | 'crashed'
} {
  return {
    kind: 'failed',
    operationRef,
    operationStatus: response.status === 'crashed' ? 'crashed' : 'finished',
    outcome: response.status === 'crashed' ? 'failure' : diagnosticOutcome(response.diagnostics ?? []),
    diagnostics: response.diagnostics?.length
      ? response.diagnostics
      : [
          {
            code: 'TYPESCRIPT_EXECUTION_FAILED',
            severity: 'error',
            message: response.error.message,
          },
        ],
    logs: response.logs ?? [],
  }
}

function diagnosticOutcome(diagnostics: TypeScriptDiagnostic[]): 'failure' | 'denied' | 'invalid' {
  if (diagnostics.some(diagnostic => diagnostic.code.includes('DENIED') || diagnostic.code.includes('FORBIDDEN'))) return 'denied'
  if (diagnostics.some(diagnostic => diagnostic.code.includes('COMPILE') || diagnostic.code.includes('RETURN'))) return 'invalid'
  return 'failure'
}
