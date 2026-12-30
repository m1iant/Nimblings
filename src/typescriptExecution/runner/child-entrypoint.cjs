const savedProcess = process
// Captured before user code loads; the response must not pass through a serializer it replaced.
const savedJsonStringify = JSON.stringify

const FORBIDDEN_GLOBALS = [
  'process',
  'global',
  'window',
  'document',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'Worker',
  'Deno',
  'Bun',
  'require',
  'eval',
  'Function',
  'console',
]

main().catch(error => {
  writeResponse({
    status: 'crashed',
    error: summarizeError(error),
    logs: [],
    diagnostics: [
      {
        code: 'TYPESCRIPT_RUNNER_CRASHED',
        severity: 'error',
        message: error instanceof Error ? error.message : String(error),
      },
    ],
  })
})

async function main() {
  const request = JSON.parse(await readStdin())
  const logs = []
  const requestedVariableWrites = []

  disableObviousGlobals()

  const moduleUrl = `data:text/javascript;base64,${Buffer.from(request.compiled_code, 'utf8').toString('base64')}`
  const imported = await import(moduleUrl)
  const entrypoint = imported.default

  if (typeof entrypoint !== 'function') {
    writeResponse({
      status: 'failed',
      error: { message: 'Compiled TypeScript did not export an executable default function.' },
      logs,
      diagnostics: [
        {
          code: 'TYPESCRIPT_RUNNER_ENTRYPOINT_INVALID',
          severity: 'error',
          message: 'Compiled TypeScript did not export an executable default function.',
        },
      ],
    })
    return
  }

  const ctx = buildContext(request, logs, requestedVariableWrites)
  try {
    const result = await withTimeout(entrypoint(ctx), request.timeout_ms)
    writeResponse({
      status: 'completed',
      result: toJsonSafe(result),
      logs,
      diagnostics: [],
      requested_variable_writes: requestedVariableWrites,
    })
  } catch (error) {
    writeResponse({
      status: 'failed',
      error: summarizeError(error),
      logs,
      diagnostics: [
        {
          code: error && error.code === 'TYPESCRIPT_TIMEOUT' ? 'TYPESCRIPT_TIMEOUT' : 'TYPESCRIPT_RUNTIME_ERROR',
          severity: 'error',
          message: withFailingLine(error instanceof Error ? error.message : String(error), error, request.compiled_code),
        },
      ],
    })
  }
}

function buildContext(request, logs, requestedVariableWrites) {
  const variablesSnapshot = request.ctx && request.ctx.variables && typeof request.ctx.variables === 'object'
    ? { ...request.ctx.variables }
    : {}
  const variables = {
    get(name) {
      return variablesSnapshot[name]
    },
  }

  if (request.kind === 'node' || request.kind === 'subgraph_receive') {
    variables.set = (name, value) => {
      const variableName = String(name)
      const safeValue = toJsonSafe(value, { allowUndefined: false })
      variablesSnapshot[variableName] = safeValue
      requestedVariableWrites.push({ name: variableName, value: safeValue })
    }
    variables.update = (name, updater) => {
      const variableName = String(name)
      const nextValue = toJsonSafe(updater(variablesSnapshot[variableName]), { allowUndefined: false })
      variablesSnapshot[variableName] = nextValue
      requestedVariableWrites.push({ name: variableName, value: nextValue })
      return nextValue
    }
  }

  return deepFreeze({
    handoffText: request.ctx ? request.ctx.handoffText : undefined,
    handoff: request.ctx ? request.ctx.handoff : undefined,
    ...(request.kind === 'subgraph_receive'
      ? {
          result: request.ctx ? request.ctx.handoff : undefined,
          resultText: request.ctx ? request.ctx.handoffText : undefined,
        }
      : {}),
    inputs: request.ctx ? request.ctx.inputs || {} : {},
    variables,
    log: {
      debug(message) {
        pushLog(logs, 'debug', message)
      },
      info(message) {
        pushLog(logs, 'info', message)
      },
      warn(message) {
        pushLog(logs, 'warn', message)
      },
      error(message) {
        pushLog(logs, 'error', message)
      },
    },
  })
}

function pushLog(logs, level, message) {
  if (logs.length >= 100) return
  logs.push({ level, message: String(message) })
}

function withTimeout(promise, timeoutMs) {
  let timeoutId
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      const error = new Error(`TypeScript execution timed out after ${timeoutMs}ms`)
      error.code = 'TYPESCRIPT_TIMEOUT'
      reject(error)
    }, timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId) clearTimeout(timeoutId)
  })
}

function disableObviousGlobals() {
  for (const name of FORBIDDEN_GLOBALS) {
    try {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        enumerable: false,
        writable: false,
        value: undefined,
      })
    } catch {
      // Best effort only; parent preflight and child process isolation remain the hard boundaries.
    }
  }
}

function toJsonSafe(value, options = {}) {
  if (value === undefined && options.allowUndefined === false) {
    throw new Error('TypeScript returned undefined for a JSON-safe variable write')
  }
  if (value === undefined) return null
  assertJsonSafe(value, '$')
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error('TypeScript returned a non JSON-safe value')
  return JSON.parse(text)
}

function assertJsonSafe(value, path) {
  if (value === null) return
  const type = typeof value
  if (type === 'string' || type === 'boolean') return
  if (type === 'number') {
    if (Number.isFinite(value)) return
    throw new Error(`TypeScript returned a non-finite number at ${path}`)
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertJsonSafe(item, `${path}[${index}]`)
    })
    return
  }
  if (type === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) throw new Error(`TypeScript returned undefined at ${path}.${key}`)
      assertJsonSafe(item, `${path}.${key}`)
    }
    return
  }
  throw new Error(`TypeScript returned a non JSON-safe value at ${path}`)
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value
  for (const nested of Object.values(value)) {
    deepFreeze(nested)
  }
  return Object.freeze(value)
}

/** The statement that threw, as compiled (types removed), so the author finds it in the code. */
function withFailingLine(message, error, compiledCode) {
  const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : ''
  const match = /data:text\/javascript;base64,[A-Za-z0-9+/=]*:(\d+):\d+/.exec(stack)
  const line = match ? String(compiledCode).split('\n')[Number(match[1]) - 1] : undefined
  return line && line.trim() ? `${message} (at: ${line.trim().slice(0, 200)})` : message
}

function summarizeError(error) {
  if (error instanceof Error) {
    return { name: error.name, message: error.message }
  }
  return { message: String(error) }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let text = ''
    savedProcess.stdin.setEncoding('utf8')
    savedProcess.stdin.on('data', chunk => {
      text += chunk
    })
    savedProcess.stdin.on('error', reject)
    savedProcess.stdin.on('end', () => resolve(text))
  })
}

function writeResponse(response) {
  savedProcess.stdout.write(savedJsonStringify(response))
}
