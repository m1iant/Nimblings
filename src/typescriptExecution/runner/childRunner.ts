import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { nodeChildProcessOptions } from '../nodeChildProcess'
import type {
  TypeScriptCancellationToken,
  TypeScriptExecutionRequest,
  TypeScriptExecutionResponse,
  TypeScriptRunner,
} from '../types'

const runnerDir = dirname(fileURLToPath(import.meta.url))
const childEntrypointPath = join(runnerDir, 'child-entrypoint.cjs')

/** Time allowed for starting Node and loading the code on top of the code's own limit. */
export const CHILD_STARTUP_GRACE_MS = 3_000

export function resolveTypeScriptChildEntrypointPath(): string {
  return childEntrypointPath
}

export class ChildProcessTypeScriptRunner implements TypeScriptRunner {
  async execute(
    request: TypeScriptExecutionRequest,
    cancellation?: TypeScriptCancellationToken,
  ): Promise<TypeScriptExecutionResponse> {
    return new Promise(resolve => {
      const { nodeBinary, env } = nodeChildProcessOptions()
      const child = spawn(nodeBinary, [childEntrypointPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      })

      let stdout = ''
      let stderr = ''
      let settled = false

      const cancel = (reason = 'cancelled') => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        child.kill('SIGKILL')
        resolve({
          status: 'crashed',
          error: { message: `TypeScript execution cancelled: ${reason}` },
          logs: [],
          diagnostics: [
            {
              code: 'TYPESCRIPT_CANCELLED',
              severity: 'error',
              message: `TypeScript execution cancelled: ${reason}`,
            },
          ],
        })
      }

      // The child times awaited code itself; this timer stops a child stuck in synchronous code, so synchronous code
      // effectively gets the limit plus the start-up grace (a busy host once made a few-line Decision take 2.3 s).
      // It decides after the I/O queued meanwhile has been read: under Node a timer can run before a reply that
      // already arrived, so a complete reply in stdout still counts. The child is stopped either way, since one that
      // answered can still be running work its code left behind.
      const timeout = setTimeout(() => setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        const answered = parseRunnerResponse(stdout)
        if (answered) {
          resolve(answered)
          return
        }
        resolve({
          status: 'timeout',
          error: { message: `TypeScript execution timed out after ${request.timeout_ms}ms` },
          logs: [],
          diagnostics: [
            {
              code: 'TYPESCRIPT_TIMEOUT',
              severity: 'error',
              message: `TypeScript execution timed out after ${request.timeout_ms}ms`,
            },
          ],
        })
      }, 50), request.timeout_ms + CHILD_STARTUP_GRACE_MS)

      cancellation?.onAbort?.(cancel)
      if (cancellation?.aborted) cancel(cancellation.reason)

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        stdout += chunk
      })
      child.stderr.on('data', chunk => {
        stderr += chunk
      })
      child.on('error', error => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve({
          status: 'crashed',
          error: { name: error.name, message: error.message },
          logs: [],
          diagnostics: [
            {
              code: 'TYPESCRIPT_RUNNER_SPAWN_FAILED',
              severity: 'error',
              message: error.message,
            },
          ],
        })
      })
      child.on('close', code => {
        if (settled) return
        settled = true
        clearTimeout(timeout)

        const response = parseRunnerResponse(stdout)
        if (response) {
          resolve(response)
          return
        }

        resolve({
          status: 'crashed',
          error: {
            message: `TypeScript child runner exited with code ${code ?? 'unknown'} without a valid protocol response`,
          },
          logs: stderr ? [{ level: 'error', message: stderr.slice(0, 2000) }] : [],
          diagnostics: [
            {
              code: 'TYPESCRIPT_RUNNER_PROTOCOL_INVALID',
              severity: 'error',
              message: stderr
                ? `TypeScript child runner returned invalid protocol output: ${stderr.slice(0, 2000)}`
                : 'TypeScript child runner returned invalid protocol output.',
            },
          ],
        })
      })

      child.stdin.end(JSON.stringify(request))
    })
  }
}

function parseRunnerResponse(stdout: string): TypeScriptExecutionResponse | null {
  try {
    const parsed = JSON.parse(stdout) as TypeScriptExecutionResponse
    if (parsed.status === 'completed' || parsed.status === 'failed' || parsed.status === 'timeout' || parsed.status === 'crashed') {
      return parsed
    }
    return null
  } catch {
    return null
  }
}
