import type { GuardCheckResult, JsonObject, JsonValue } from '../core'

export type TypeScriptExecutionKind = 'node' | 'decision' | 'guard' | 'subgraph_prepare' | 'subgraph_receive'

export type TypeScriptCompileVariable = {
  name: string
  type: 'string' | 'number' | 'boolean' | 'json'
}

export type TypeScriptCompileBindings = {
  variables: readonly TypeScriptCompileVariable[]
  readableVariables?: readonly string[]
  writableVariables?: readonly string[]
  /** For `subgraph_prepare`: declared variables of the target subgraph (checked as the return object shape). */
  targetVariables?: readonly TypeScriptCompileVariable[]
}

export type TypeScriptOperationRef = {
  typescriptExecutionId: string
  operationId: string
}

export type TypeScriptInputValue = {
  sourceNodeId: string
  /** Readable text of the result: a string result as is, a `{ text, data? }` result's text, other JSON serialized. */
  text: string
  /** The stored result value: a string, or the producer's `{ text, data? }` object (AINode, ShellNode, ToolNode), or an InputNode answer. */
  value: JsonValue
  json?: JsonValue
  enum?: string
  regex_match?: JsonValue
  /** On the TypeScriptNode where parallel branches end: how this branch ended this round. */
  status?: 'succeeded' | 'failed' | 'skipped'
  /** For a failed branch: the node that failed and why. */
  error?: { graph_node_id: string; message: string }
}

export type TypeScriptRunnerContextData = {
  handoffText?: string
  /** The current execution predecessor's result value; see `TypeScriptInputValue.value`. */
  handoff?: JsonValue
  inputs: Record<string, TypeScriptInputValue>
  variables: JsonObject
}

export type TypeScriptDiagnostic = {
  code: string
  message: string
  severity: 'error' | 'warning' | 'info'
  path?: Array<string | number>
}

export type TypeScriptRunnerLog = {
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
}

export type GraphVariableWriteRequest = {
  name: string
  value: JsonValue
}

export type TypeScriptExecutionRequest = {
  kind: TypeScriptExecutionKind
  compiled_code: string
  timeout_ms: number
  ctx: TypeScriptRunnerContextData
}

export type TypeScriptCancellationToken = {
  readonly aborted: boolean
  readonly reason?: string
  onAbort?(listener: (reason: string) => void): void
}

export type TypeScriptExecutionResponse =
  | {
      status: 'completed'
      result: JsonValue
      logs: TypeScriptRunnerLog[]
      diagnostics: TypeScriptDiagnostic[]
      requested_variable_writes?: GraphVariableWriteRequest[]
    }
  | {
      status: 'failed' | 'timeout' | 'crashed'
      error: {
        name?: string
        message: string
      }
      logs?: TypeScriptRunnerLog[]
      diagnostics?: TypeScriptDiagnostic[]
    }

export type TypeScriptFailedOutcome = {
  kind: 'failed'
  operationRef?: TypeScriptOperationRef
  diagnostics: TypeScriptDiagnostic[]
  logs?: TypeScriptRunnerLog[]
  operationStatus: 'finished' | 'crashed'
  outcome: 'failure' | 'denied' | 'invalid'
}

export type RunTypeScriptInput = {
  code: string
  operationRef: TypeScriptOperationRef
  compileBindings?: TypeScriptCompileBindings
  handoffText?: string
  handoffValue?: JsonValue
  inputs?: Record<string, TypeScriptInputValue>
  variableSnapshot?: JsonObject
  timeoutMs?: number
  cancellation?: TypeScriptCancellationToken
}

export type TypeScriptNodeExecutionOutcome =
  | {
      kind: 'succeeded'
      operationRef: TypeScriptOperationRef
      resultText: string
      requestedVariableWrites: GraphVariableWriteRequest[]
      diagnostics: TypeScriptDiagnostic[]
      logs: TypeScriptRunnerLog[]
    }
  | TypeScriptFailedOutcome

export type TypeScriptDecisionExecutionOutcome =
  | {
      kind: 'succeeded'
      operationRef: TypeScriptOperationRef
      value: string | boolean
      diagnostics: TypeScriptDiagnostic[]
      logs: TypeScriptRunnerLog[]
    }
  | TypeScriptFailedOutcome

export type TypeScriptGuardExecutionOutcome =
  | {
      kind: 'succeeded'
      operationRef: TypeScriptOperationRef
      result: GuardCheckResult
      diagnostics: TypeScriptDiagnostic[]
      logs: TypeScriptRunnerLog[]
    }
  | TypeScriptFailedOutcome

export type TypeScriptSubgraphPrepareOutcome =
  | {
      kind: 'succeeded'
      operationRef: TypeScriptOperationRef
      initialVariables: JsonObject
      diagnostics: TypeScriptDiagnostic[]
      logs: TypeScriptRunnerLog[]
    }
  | TypeScriptFailedOutcome

export type TypeScriptSubgraphReceiveOutcome =
  | {
      kind: 'succeeded'
      operationRef: TypeScriptOperationRef
      resultValue: JsonValue
      requestedVariableWrites: GraphVariableWriteRequest[]
      diagnostics: TypeScriptDiagnostic[]
      logs: TypeScriptRunnerLog[]
    }
  | TypeScriptFailedOutcome

export type TypeScriptRunner = {
  execute(
    request: TypeScriptExecutionRequest,
    cancellation?: TypeScriptCancellationToken,
  ): Promise<TypeScriptExecutionResponse>
}

export type TypeScriptExecutionService = {
  runTypeScriptNode(input: RunTypeScriptInput): Promise<TypeScriptNodeExecutionOutcome>
  runTypeScriptDecision(input: RunTypeScriptInput): Promise<TypeScriptDecisionExecutionOutcome>
  runTypeScriptGuard(input: RunTypeScriptInput): Promise<TypeScriptGuardExecutionOutcome>
  runSubgraphPrepare?(input: RunTypeScriptInput): Promise<TypeScriptSubgraphPrepareOutcome>
  runSubgraphReceive?(input: RunTypeScriptInput): Promise<TypeScriptSubgraphReceiveOutcome>
}
