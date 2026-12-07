import { execFileSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { createTypeScriptExecutionService } from '../../../../../typescriptExecution/index'
import { CHILD_STARTUP_GRACE_MS, ChildProcessTypeScriptRunner, resolveTypeScriptChildEntrypointPath } from '../../../../../typescriptExecution/runner/childRunner'
import { createToolCancellationController } from '../../../../../tools'
import {
  coverageChildPids,
  recordCoverageScenario,
  waitForCoverageChildCheckpoint,
} from '../../../../support/coverage/typescriptChildScenario.support'
import { testTime } from "../../../../support/common/testTime";

describe('typescript execution service', () => {
  it('runs TypeScriptNode code in the child runner and returns string handoff text', async () => {
    const childPidsBefore = coverageChildPids()
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptNode({
      code: 'ctx.log.info("running"); return `hello ${ctx.handoffText}`',
      operationRef: { typescriptExecutionId: 'typescript_execution_1', operationId: 'operation_1' },
      handoffText: 'world',
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(result).toMatchObject({
      kind: 'succeeded',
      resultText: 'hello world',
      logs: [{ level: 'info', message: 'running' }],
    })
    recordCoverageScenario('successful', childPidsBefore)
  })

  it('returns TypeScriptNode variable write requests without committing them', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptNode({
      code: [
        'const count = ctx.variables.get("count") ?? 0',
        'ctx.variables.set("count", count + 1)',
        'ctx.variables.update("count", value => value + 1)',
        'return `count=${ctx.variables.get("count")}`',
      ].join('\n'),
      operationRef: { typescriptExecutionId: 'typescript_execution_writes', operationId: 'operation_writes' },
      inputs: {},
      variableSnapshot: { count: 1 },
      timeoutMs: 1000,
    })

    expect(result).toMatchObject({
      kind: 'succeeded',
      resultText: 'count=3',
      requestedVariableWrites: [
        { name: 'count', value: 2 },
        { name: 'count', value: 3 },
      ],
    })
  })

  it('lets TypeScriptNode code read the time and random numbers', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptNode({
      code: [
        'ctx.variables.set("started_at", Date.now())',
        '// @ts-ignore host API without declarations',
        'const host = typeof performance.now() === "number" && typeof crypto.randomUUID() === "string"',
        'const clock = new Date().getTime() > 0 && typeof new Intl.DateTimeFormat("en").format() === "string"',
        'return String(host && clock && Math.random() < 1)',
      ].join('\n'),
      operationRef: { typescriptExecutionId: 'typescript_execution_clock', operationId: 'operation_clock' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(result).toMatchObject({ kind: 'succeeded', resultText: 'true' })
    expect(result.kind === 'succeeded' && result.requestedVariableWrites).toEqual([{ name: 'started_at', value: expect.any(Number) }])
  })

  it('fails invalid variable write values instead of coercing them to null', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptNode({
      code: 'ctx.variables.set("count", undefined); return "not reached"',
      operationRef: { typescriptExecutionId: 'typescript_execution_bad_write', operationId: 'operation_bad_write' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain('TYPESCRIPT_RUNTIME_ERROR')
    }
  })

  it('runs DecisionNode code and preserves string or boolean branch values', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptDecision({
      code: 'return ctx.inputs.analysis.text.trim() === "ship" ? "ship" : false',
      operationRef: { typescriptExecutionId: 'typescript_execution_2', operationId: 'operation_2' },
      inputs: {
        analysis: {
          sourceNodeId: 'analysis',
          value: 'ship', text: 'ship',
        },
      },
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(result).toMatchObject({ kind: 'succeeded', value: 'ship' })
  })

  it('runs TypeScript Guard code and normalizes boolean or GuardCheckResult returns', async () => {
    const service = createTypeScriptExecutionService()

    const booleanResult = await service.runTypeScriptGuard({
      code: 'return ctx.inputs.verdict.text === "ship"',
      operationRef: { typescriptExecutionId: 'typescript_execution_guard_bool', operationId: 'operation_guard_bool' },
      inputs: {
        verdict: { sourceNodeId: 'classifier', value: 'ship', text: 'ship' },
      },
      variableSnapshot: {},
      timeoutMs: 1000,
    })
    const objectResult = await service.runTypeScriptGuard({
      code: 'return { ok: false, reason: "custom failure" }',
      operationRef: { typescriptExecutionId: 'typescript_execution_guard_object', operationId: 'operation_guard_object' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(booleanResult).toMatchObject({ kind: 'succeeded', result: { ok: true } })
    expect(objectResult).toMatchObject({
      kind: 'succeeded',
      result: { ok: false, reason: 'custom failure' },
    })
  })

  it('rejects TypeScript Guard variable write requests', async () => {
    const service = createTypeScriptExecutionService({
      runner: {
        async execute() {
          return {
            status: 'completed',
            result: true,
            logs: [],
            diagnostics: [],
            requested_variable_writes: [{ name: 'count', value: 2 }],
          }
        },
      },
    })

    const result = await service.runTypeScriptGuard({
      code: 'return true',
      operationRef: { typescriptExecutionId: 'typescript_execution_guard_write', operationId: 'operation_guard_write' },
      inputs: {},
      variableSnapshot: { count: 1 },
      timeoutMs: 1000,
    })

    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain('TYPESCRIPT_GUARD_WRITE_REJECTED')
    }
  })

  it.each([
    {
      name: 'block non-string return',
      method: 'runTypeScriptNode' as const,
      result: 42,
      writes: [],
      diagnostic: {
        code: 'TYPESCRIPT_NODE_RETURN_NOT_STRING',
        severity: 'error',
        message: 'TypeScriptNode must return string Handoff Text.',
      },
    },
    {
      name: 'decision invalid return before rejected writes',
      method: 'runTypeScriptDecision' as const,
      result: 42,
      writes: [{ name: 'count', value: 2 }],
      diagnostic: {
        code: 'TYPESCRIPT_DECISION_RETURN_INVALID',
        severity: 'error',
        message: 'DecisionNode TypeScript must return a string case key or boolean.',
      },
    },
    {
      name: 'decision rejected writes',
      method: 'runTypeScriptDecision' as const,
      result: true,
      writes: [{ name: 'count', value: 2 }],
      diagnostic: {
        code: 'TYPESCRIPT_DECISION_WRITE_REJECTED',
        severity: 'error',
        message: 'DecisionNode TypeScript is read-only and cannot request variable writes.',
      },
    },
    {
      name: 'guard rejected writes before invalid return',
      method: 'runTypeScriptGuard' as const,
      result: 42,
      writes: [{ name: 'count', value: 2 }],
      diagnostic: {
        code: 'TYPESCRIPT_GUARD_WRITE_REJECTED',
        severity: 'error',
        message: 'TypeScript Guard is read-only and cannot request variable writes.',
      },
    },
    {
      name: 'guard invalid return',
      method: 'runTypeScriptGuard' as const,
      result: 42,
      writes: [],
      diagnostic: {
        code: 'TYPESCRIPT_GUARD_RETURN_INVALID',
        severity: 'error',
        message: 'TypeScript Guard must return boolean or GuardCheckResult.',
      },
    },
  ])('preserves the complete invalid TypeScript outcome for $name', async ({ method, result, writes, diagnostic }) => {
    const logs = [{ level: 'info' as const, message: 'runner log before invalid outcome' }]
    const diagnostics = [{ code: 'RUNNER_NOTE', severity: 'warning' as const, message: 'runner diagnostic before invalid outcome' }]
    const operationRef = { typescriptExecutionId: 'typescript_execution_invalid_outcome', operationId: 'operation_invalid_outcome' }
    const service = createTypeScriptExecutionService({
      runner: {
        async execute() {
          return { status: 'completed', result, requested_variable_writes: writes, logs, diagnostics }
        },
      },
    })

    expect(await service[method]({
      code: method === 'runTypeScriptNode' ? 'return "ok"' : 'return true',
      operationRef,
    })).toEqual({
      kind: 'failed',
      operationRef,
      outcome: 'invalid',
      operationStatus: 'finished',
      diagnostics: [...diagnostics, diagnostic],
      logs,
    })
  })

  it('preserves the complete parent rejection of a non-JSON-safe TypeScript result', async () => {
    const logs = [{ level: 'warn' as const, message: 'runner log before parent validation' }]
    const operationRef = { typescriptExecutionId: 'typescript_execution_not_json_safe', operationId: 'operation_not_json_safe' }
    const service = createTypeScriptExecutionService({
      runner: {
        async execute() {
          return { status: 'completed', result: NaN, logs, diagnostics: [] }
        },
      },
    })

    expect(await service.runTypeScriptNode({ code: 'return "ok"', operationRef })).toEqual({
      kind: 'failed',
      operationRef,
      outcome: 'failure',
      operationStatus: 'finished',
      diagnostics: [{
        code: 'TYPESCRIPT_RESULT_NOT_JSON_SAFE',
        severity: 'error',
        message: 'TypeScript runner returned a result that is not JSON-safe.',
      }],
      logs,
    })
  })

  it('rejects forbidden globals before spawning execution', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptDecision({
      code: 'return process.cwd()',
      operationRef: { typescriptExecutionId: 'typescript_execution_3', operationId: 'operation_3' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain('TYPESCRIPT_FORBIDDEN_GLOBAL')
    }
  })

  it('tells code that names its own variable after a reserved global to rename it', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptDecision({
      code: 'const global = ["a"]; return global[0]',
      operationRef: { typescriptExecutionId: 'typescript_execution_reserved', operationId: 'operation_reserved' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 1000,
    })

    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.diagnostics).toHaveLength(2)
      for (const diagnostic of result.diagnostics) {
        expect(diagnostic).toMatchObject({ code: 'TYPESCRIPT_FORBIDDEN_GLOBAL' })
        expect(diagnostic.message).toContain('global is a reserved name in Nimblings TypeScript, also for a name the code declares (a variable, function or parameter); give it another name.')
      }
    }
  })

  it('says how to write a reserved name used as a field or as the code\'s own function', async () => {
    const service = createTypeScriptExecutionService()
    const messages = async (code: string) => {
      const result = await service.runTypeScriptDecision({
        code,
        operationRef: { typescriptExecutionId: 'typescript_execution_field', operationId: 'operation_field' },
        inputs: {},
        variableSnapshot: {},
        timeoutMs: 1000,
      })
      return result.kind === 'failed' ? result.diagnostics.map(diagnostic => diagnostic.message) : []
    }

    const fieldMessage = 'document is a reserved name in Nimblings TypeScript, also as a field name; read such a field as value["document"] and write the key in quotes ("document") in a type, an object or a destructuring.'
    expect(await messages('const r = ctx.handoff as any; return String(r.data.document)')).toEqual([fieldMessage])
    expect(await messages('const r = ctx.handoff as { data: { document: string } }; const { document: doc } = r.data; return doc')).toEqual([fieldMessage, fieldMessage])
    expect(await messages('const r: { data: { "document": string } } = { data: { "document": "a" } }; const { "document": doc } = r.data; return r.data["document"] + doc')).toEqual([])
    expect(await messages('function process(): string { return "a" } return process()')).toEqual([
      'process is a reserved name in Nimblings TypeScript, also for a name the code declares (a variable, function or parameter); give it another name.',
      'process is a reserved name in Nimblings TypeScript, also for a name the code declares (a variable, function or parameter); give it another name.',
    ])
  })

  it('kills timed-out child executions at the operation boundary', async () => {
    const childPidsBefore = coverageChildPids()
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptDecision({
      code: 'while (true) {}',
      operationRef: { typescriptExecutionId: 'typescript_execution_4', operationId: 'operation_4' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: process.env.NIMBLINGS_TYPESCRIPT_CHILD_COVERAGE_DIRECTORY ? 500 : 50,
    })

    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.operationStatus).toBe('finished')
      expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain('TYPESCRIPT_TIMEOUT')
    }
    recordCoverageScenario('timeout', childPidsBefore)
  }, testTime(15_000))

  it('does not count a busy host against the code\'s limit', async () => {
    // Host-side scheduling delay must not consume the child's code execution budget.
    const inner = new ChildProcessTypeScriptRunner()
    const service = createTypeScriptExecutionService({
      runner: {
        execute(request, cancellation) {
          const running = inner.execute(request, cancellation)
          const busyUntil = Date.now() + request.timeout_ms + 1_000
          while (Date.now() < busyUntil) {
            // The child has been spawned; this process stays busy past the limit but within the start-up grace.
          }
          return running
        },
      },
    })

    const result = await service.runTypeScriptDecision({
      code: 'return "go"',
      operationRef: { typescriptExecutionId: 'typescript_execution_busy_host', operationId: 'operation_busy_host' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 100,
    })

    expect(result).toMatchObject({ kind: 'succeeded', value: 'go' })
    expect(CHILD_STARTUP_GRACE_MS).toBeGreaterThan(1_000)
  }, testTime(15_000))

  it('stops a child that answered but keeps running work its code left behind', async () => {
    const service = createTypeScriptExecutionService()

    const result = await service.runTypeScriptDecision({
      code: 'const spin = async () => { for (let i = 0; i < 50; i++) await null; while (true) {} }\nvoid spin()\nreturn "go"',
      operationRef: { typescriptExecutionId: 'typescript_execution_left_work', operationId: 'operation_left_work' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: 100,
    })

    expect(result).toMatchObject({ kind: 'succeeded', value: 'go' })
    // Children of this test process only, so runners in other test files do not count.
    const leftover = () => execFileSync('ps', ['-axo', 'pid=,ppid=,stat=,command='], { encoding: 'utf8' })
      .split('\n')
      .filter(line => line.includes(resolveTypeScriptChildEntrypointPath()))
      .map(line => line.trim().split(/\s+/))
      .filter(([, ppid, stat]) => Number(ppid) === process.pid && !stat?.startsWith('Z'))
    const deadline = Date.now() + testTime(2_000)
    while (leftover().length > 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    expect(leftover()).toEqual([])
  }, testTime(15_000))

  it('kills the TypeScript child immediately when execution is stopped', async () => {
    const childPidsBefore = coverageChildPids()
    const service = createTypeScriptExecutionService()
    const cancellation = createToolCancellationController()
    const startedAt = Date.now()
    const running = service.runTypeScriptDecision({
      code: 'while (true) {}',
      operationRef: { typescriptExecutionId: 'typescript_execution_cancel', operationId: 'operation_cancel' },
      inputs: {},
      variableSnapshot: {},
      timeoutMs: testTime(5000),
      cancellation,
    })
    await waitForCoverageChildCheckpoint(childPidsBefore)
    cancellation.abort('interrupted')

    const result = await running

    expect(Date.now() - startedAt).toBeLessThan(testTime(1000))
    expect(result.kind).toBe('failed')
    if (result.kind === 'failed') {
      expect(result.operationStatus).toBe('crashed')
      expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain('TYPESCRIPT_CANCELLED')
    }
    recordCoverageScenario('cancel', childPidsBefore)
  })

  it('reports a child spawn failure without masking the process shard', async () => {
    const childPidsBefore = coverageChildPids()
    const previousBinary = process.env.NIMBLINGS_NODE_BINARY
    process.env.NIMBLINGS_NODE_BINARY = '/nimblings-coverage-intentionally-missing-node'
    try {
      const service = createTypeScriptExecutionService()
      const result = await service.runTypeScriptDecision({
        code: 'return true',
        operationRef: {
          typescriptExecutionId: 'typescript_execution_spawn_failure',
          operationId: 'operation_spawn_failure',
        },
        inputs: {},
        variableSnapshot: {},
        timeoutMs: 1000,
      })

      expect(result.kind).toBe('failed')
      if (result.kind === 'failed') {
        expect(result.operationStatus).toBe('crashed')
        expect(result.diagnostics.map(diagnostic => diagnostic.code)).toContain('TYPESCRIPT_RUNNER_SPAWN_FAILED')
      }
      recordCoverageScenario('spawn_failure', childPidsBefore)
    } finally {
      if (previousBinary === undefined) delete process.env.NIMBLINGS_NODE_BINARY
      else process.env.NIMBLINGS_NODE_BINARY = previousBinary
    }
  })
})
