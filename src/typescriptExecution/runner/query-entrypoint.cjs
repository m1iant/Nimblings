// Evaluates one read-only JSON query (a JavaScript arrow function such as `v => v.items.length`)
// in a separate V8 context: no Node globals, no module loading, no code generation from strings,
// no clock or randomness. The value enters as JSON text, so every object the query sees belongs
// to that context. The parent process bounds time and memory and reads one JSON line back.
const vm = require('node:vm')

const savedStringify = JSON.stringify

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => { input += chunk })
process.stdin.on('end', () => {
  let request
  try {
    request = JSON.parse(input)
  } catch (error) {
    return respond({ ok: false, message: `The query runner received no request: ${message(error)}` })
  }
  try {
    respond({ ok: true, value_json: evaluate(request) })
  } catch (error) {
    respond({ ok: false, message: message(error) })
  }
})

function evaluate(request) {
  // A null-prototype global keeps the host realm's Object and Function out of reach.
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  })
  vm.runInContext(`'use strict';
    delete globalThis.Date;
    delete globalThis.SharedArrayBuffer;
    delete globalThis.Atomics;
    delete globalThis.WebAssembly;
    Object.defineProperty(Math, 'random', { value() { throw new Error('Math.random is not available in a query.') } });`, context)
  context.__input = request.value_json
  // The parent refuses import(...) on the syntax tree; should one still run, it fails with an
  // error of this context, never a host object whose constructor could reach the host realm.
  const ContextError = vm.runInContext('Error', context)
  let script
  try {
    script = new vm.Script(`'use strict';
      (() => {
        const query = (${request.expression}\n);
        if (typeof query !== 'function') throw new TypeError('The query must be a function such as v => v.items.');
        const result = query(JSON.parse(__input));
        if (result !== null && typeof result === 'object' && typeof result.then === 'function')
          throw new TypeError('The query must return a JSON value, not a Promise.');
        if (result === undefined) throw new TypeError('The query returned undefined; return a JSON value.');
        const text = JSON.stringify(result);
        if (text === undefined) throw new TypeError('The query returned a value that is not JSON.');
        return text;
      })()`, { filename: 'query.js', importModuleDynamically() { throw new ContextError('A query cannot load modules.') } })
  } catch (error) {
    throw new Error(`The query does not parse: ${message(error)}`)
  }
  const text = script.runInContext(context, { timeout: request.timeout_ms })
  if (typeof text !== 'string') throw new TypeError('The query returned a value that is not JSON.')
  return text
}

function message(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

// Exit once the answer is written: nothing the query scheduled may run afterwards.
function respond(response) {
  process.stdout.write(savedStringify(response), () => process.exit(0))
}
