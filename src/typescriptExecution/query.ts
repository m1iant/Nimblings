import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

import type { JsonValue } from '../core'
import { nodeChildProcessOptions } from './nodeChildProcess'

/** A query reads one value; it gets the same short limit as a Decision. */
export const JSON_QUERY_TIMEOUT_MS = 2_000

const queryEntrypointPath = join(dirname(fileURLToPath(import.meta.url)), 'runner', 'query-entrypoint.cjs')

/**
 * Evaluate a read-only JavaScript arrow function such as `v => Object.keys(v.recipes)` on one
 * JSON value. It runs in its own V8 context inside a child process (runner/query-entrypoint.cjs):
 * no Node globals or module loading, no code built from strings, no clock or randomness, and the
 * value enters as JSON text. Synchronous so an Introspection read can apply it where it selects
 * content; the 2 s limit and a 256 MB heap bound the wait and the memory.
 */
export function runJsonQuerySync(
  expression: string,
  value: JsonValue,
  timeoutMs = JSON_QUERY_TIMEOUT_MS,
): { ok: true; value: JsonValue } | { ok: false; message: string } {
  const loading = moduleLoadingIn(expression)
  if (loading) return { ok: false, message: `A query cannot load modules (${loading}).` }
  // --experimental-vm-modules lets the runner's own import() hook answer with an error of the query's context.
  const { nodeBinary, env } = nodeChildProcessOptions()
  const child = spawnSync(nodeBinary, ['--max-old-space-size=256', '--experimental-vm-modules', '--no-warnings', queryEntrypointPath], {
    input: JSON.stringify({ expression, value_json: JSON.stringify(value), timeout_ms: timeoutMs }),
    env,
    timeout: timeoutMs + 1_000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf8',
  })
  if (child.error) return { ok: false, message: `The query did not finish: ${child.error.message}` }
  let response: { ok: true; value_json: string } | { ok: false; message: string }
  try {
    response = JSON.parse(child.stdout)
  } catch {
    return { ok: false, message: `The query did not finish${child.signal ? ` (${child.signal})` : ''}${child.stderr ? `: ${child.stderr.slice(0, 500)}` : '.'}` }
  }
  if (!response.ok) return response
  return { ok: true, value: JSON.parse(response.value_json) as JsonValue }
}

/** `import(...)` or `import.meta` anywhere in the query, found on its syntax tree. */
function moduleLoadingIn(expression: string): string | undefined {
  const source = ts.createSourceFile('query.js', `(${expression}\n)`, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  let found: string | undefined
  const visit = (node: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) found = 'import(...)'
    else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) found = 'import.meta'
    else ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}
