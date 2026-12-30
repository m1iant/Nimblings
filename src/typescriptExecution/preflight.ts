import ts from 'typescript'

import type {
  TypeScriptCompileBindings,
  TypeScriptCompileVariable,
  TypeScriptDiagnostic,
  TypeScriptExecutionKind,
} from './types'

const FORBIDDEN_IDENTIFIERS = new Set([
  'process',
  'global',
  'globalThis',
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
])

const FORBIDDEN_MODULE_HINTS = new Set([
  'fs',
  'child_process',
  'net',
  'http',
  'https',
])

const GENERATED_FILE_NAME = '/nimblings-generated.ts'
const AMBIENT_FILE_NAME = '/nimblings-runtime.d.ts'

const NIMBLINGS_RUNTIME_DECLARATIONS = `
type __NimblingsJsonPrimitive = string | number | boolean | null
type __NimblingsJsonValue = __NimblingsJsonPrimitive | __NimblingsJsonValue[] | { [key: string]: __NimblingsJsonValue }
type __NimblingsInputValue = {
  sourceNodeId: string
  /** Readable text of the result; for a { text, data? } result object this is its text. */
  text: string
  /** The stored result value: a string, or the producer's { text, data? } object, or an InputNode answer. */
  value: any
  json?: any
  enum?: any
  regex_match?: any
  /** Where parallel branches end: "succeeded", "failed" (see error) or "skipped" (the fork gave this branch no share this round). */
  status?: 'succeeded' | 'failed' | 'skipped'
  /** For a failed branch: the node that failed and why. */
  error?: { graph_node_id: string; message: string }
}
type __NimblingsGuardCheckResult = {
  ok: boolean
  reason?: string
  expected?: __NimblingsJsonValue
  actual?: __NimblingsJsonValue
  normalized_value?: __NimblingsJsonValue
  repair_hint?: string
  failing_input?: {
    input_name?: string
    source_node_id?: string
    edge_id?: string
  }
}
type __NimblingsVariableReader<TVariables> = {
  get<TKey extends keyof TVariables & string>(name: TKey): TVariables[TKey] | undefined
}
type __NimblingsVariableWriter<TVariables> = {
  set<TKey extends keyof TVariables & string>(name: TKey, value: TVariables[TKey]): void
  update<TKey extends keyof TVariables & string>(
    name: TKey,
    updater: (current: TVariables[TKey] | undefined) => TVariables[TKey],
  ): TVariables[TKey]
}
type __NimblingsBaseContext<TReadableVariables> = {
  readonly handoffText?: string
  /** The execution predecessor's result value: a string, or its { text, data? } result object. */
  readonly handoff?: any
  readonly inputs: Readonly<Record<string, __NimblingsInputValue>>
  readonly variables: __NimblingsVariableReader<TReadableVariables>
  readonly log: {
    debug(message: unknown): void
    info(message: unknown): void
    warn(message: unknown): void
    error(message: unknown): void
  }
}
type __NimblingsNodeContext<TReadableVariables, TWritableVariables> =
  __NimblingsBaseContext<TReadableVariables> & {
    readonly variables: __NimblingsVariableReader<TReadableVariables> & __NimblingsVariableWriter<TWritableVariables>
  }
type __NimblingsSubgraphReceiveContext<TReadableVariables, TWritableVariables> =
  __NimblingsNodeContext<TReadableVariables, TWritableVariables> & {
    /** The subgraph's final Flow result value (string or JSON object). */
    readonly result: any
    /** Readable text of the subgraph's final Flow result. */
    readonly resultText?: string
  }
`

export type PreflightCompileResult =
  | {
      ok: true
      compiledCode: string
      diagnostics: TypeScriptDiagnostic[]
    }
  | {
      ok: false
      diagnostics: TypeScriptDiagnostic[]
    }

export function preflightAndCompileTypeScript(input: {
  kind: TypeScriptExecutionKind
  code: string
  bindings?: TypeScriptCompileBindings
}): PreflightCompileResult {
  const policyDiagnostics = preflightPolicyDiagnostics(input.code)
  if (policyDiagnostics.length > 0) {
    return { ok: false, diagnostics: policyDiagnostics }
  }

  const wrapped = wrapSource(input)
  const compiled = compileVirtualProgram(wrapped.source, wrapped.snippetStartLine)
  if (!compiled.ok) return compiled

  return {
    ok: true,
    compiledCode: compiled.compiledCode,
    diagnostics: [],
  }
}

function compileVirtualProgram(
  sourceText: string,
  snippetStartLine: number,
): PreflightCompileResult {
  const compilerOptions: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts'],
    types: [],
    strict: true,
    noImplicitReturns: true,
    noEmitOnError: true,
    skipLibCheck: true,
  }
  const sourceFiles = new Map<string, string>([
    [GENERATED_FILE_NAME, sourceText],
    [AMBIENT_FILE_NAME, NIMBLINGS_RUNTIME_DECLARATIONS],
  ])
  const host = ts.createCompilerHost(compilerOptions, true)
  const baseGetSourceFile = host.getSourceFile.bind(host)
  const baseReadFile = host.readFile.bind(host)
  const baseFileExists = host.fileExists.bind(host)
  let compiledCode: string | undefined

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    const source = sourceFiles.get(fileName)
    if (source !== undefined) {
      return ts.createSourceFile(fileName, source, languageVersion, true, ts.ScriptKind.TS)
    }
    return baseGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
  }
  host.readFile = fileName => sourceFiles.get(fileName) ?? baseReadFile(fileName)
  host.fileExists = fileName => sourceFiles.has(fileName) || baseFileExists(fileName)
  host.writeFile = (fileName, text) => {
    if (fileName.endsWith('nimblings-generated.js')) compiledCode = text
  }

  const program = ts.createProgram({
    rootNames: [AMBIENT_FILE_NAME, GENERATED_FILE_NAME],
    options: compilerOptions,
    host,
  })
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)
    .map(diagnostic =>
      typeScriptDiagnosticToRuntimeDiagnostic(diagnostic, snippetStartLine),
    )
  if (diagnostics.length > 0) return { ok: false, diagnostics }

  const emit = program.emit()
  const emitDiagnostics = emit.diagnostics
    .filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)
    .map(diagnostic =>
      typeScriptDiagnosticToRuntimeDiagnostic(diagnostic, snippetStartLine),
    )
  if (emitDiagnostics.length > 0) {
    return { ok: false, diagnostics: emitDiagnostics }
  }
  if (emit.emitSkipped || !compiledCode) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'TYPESCRIPT_COMPILE_ERROR',
          severity: 'error',
          message: 'TypeScript compiler did not emit executable JavaScript.',
        },
      ],
    }
  }

  return { ok: true, compiledCode, diagnostics: [] }
}

function preflightPolicyDiagnostics(code: string): TypeScriptDiagnostic[] {
  const source = ts.createSourceFile('nimblings-generated.ts', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const diagnostics: TypeScriptDiagnostic[] = []
  const declaredNames = namesDeclaredIn(source)

  function visit(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isExportAssignment(node) ||
      hasExportModifier(node)
    ) {
      diagnostics.push(policyDiagnostic('TYPESCRIPT_IMPORTS_DENIED', 'Imports and exports are not allowed in Nimblings TypeScript.', node, source))
      return
    }

    if (ts.isImportTypeNode(node)) {
      diagnostics.push(policyDiagnostic('TYPESCRIPT_IMPORTS_DENIED', 'Import types are not allowed in Nimblings TypeScript.', node, source))
      return
    }

    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      diagnostics.push(policyDiagnostic('TYPESCRIPT_DYNAMIC_IMPORT_DENIED', 'Dynamic import is not allowed in Nimblings TypeScript.', node, source))
      return
    }

    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && FORBIDDEN_IDENTIFIERS.has(node.expression.text)) {
      diagnostics.push(policyDiagnostic('TYPESCRIPT_FORBIDDEN_GLOBAL', reservedNameMessage(node.expression, declaredNames), node, source))
      return
    }

    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      diagnostics.push(policyDiagnostic('TYPESCRIPT_FORBIDDEN_GLOBAL', 'Function is not available in Nimblings TypeScript.', node, source))
      return
    }

    if (ts.isIdentifier(node) && FORBIDDEN_IDENTIFIERS.has(node.text)) {
      diagnostics.push(policyDiagnostic('TYPESCRIPT_FORBIDDEN_GLOBAL', reservedNameMessage(node, declaredNames), node, source))
      return
    }

    if (ts.isStringLiteralLike(node)) {
      const text = node.text
      if (text.startsWith('node:') || FORBIDDEN_MODULE_HINTS.has(text)) {
        diagnostics.push(policyDiagnostic('TYPESCRIPT_NODE_BUILTIN_DENIED', `Node module ${JSON.stringify(text)} is not allowed.`, node, source))
        return
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(source)
  return diagnostics
}

/** A reserved name used as a field or as the code's own variable is still rejected, with how to write it instead. */
function reservedNameMessage(name: ts.Identifier, declaredNames: ReadonlySet<string>): string {
  const parent = name.parent
  const asField =
    ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name === name) ||
    (ts.isBindingElement(parent) && parent.propertyName === name)
  if (asField)
    return `${name.text} is a reserved name in Nimblings TypeScript, also as a field name; read such a field as value["${name.text}"] and write the key in quotes ("${name.text}") in a type, an object or a destructuring.`
  if (declaredNames.has(name.text))
    return `${name.text} is a reserved name in Nimblings TypeScript, also for a name the code declares (a variable, function or parameter); give it another name.`
  return `${name.text} is not available in Nimblings TypeScript.`
}

/** Names the code declares itself, so a reserved name used as a variable gets a rename hint. */
function namesDeclaredIn(source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  function visit(node: ts.Node): void {
    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) ||
        ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name !== undefined && ts.isIdentifier(node.name)
    ) {
      names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return names
}

function hasExportModifier(node: ts.Node): boolean {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some(
        modifier =>
          modifier.kind === ts.SyntaxKind.ExportKeyword ||
          modifier.kind === ts.SyntaxKind.DefaultKeyword,
      ),
  )
}

function wrapSource(input: {
  kind: TypeScriptExecutionKind
  code: string
  bindings?: TypeScriptCompileBindings
}): { source: string; snippetStartLine: number } {
  const declarations = variableTypeDeclarations(input.bindings)
  const contextType =
    input.kind === 'node'
      ? '__NimblingsNodeContext<__NimblingsReadableVariables, __NimblingsWritableVariables>'
      : input.kind === 'subgraph_receive'
        ? '__NimblingsSubgraphReceiveContext<__NimblingsReadableVariables, __NimblingsWritableVariables>'
        : '__NimblingsBaseContext<__NimblingsReadableVariables>'
  const returnType =
    input.kind === 'node'
      ? 'string'
      : input.kind === 'decision'
        ? 'string | boolean'
        : input.kind === 'subgraph_prepare'
          ? '__NimblingsSubgraphInitialVariables'
          : input.kind === 'subgraph_receive'
            ? '__NimblingsJsonValue'
            : 'boolean | __NimblingsGuardCheckResult'
  const prefix = `${declarations}\nexport default async function __nimblingsGeneratedTypeScript(ctx: ${contextType}): Promise<${returnType}> {\n`
  return {
    source: `${prefix}${input.code}\n}\n`,
    snippetStartLine: lineCount(prefix) + 1,
  }
}

function variableTypeDeclarations(bindings?: TypeScriptCompileBindings): string {
  if (!bindings) {
    return [
      'type __NimblingsReadableVariables = Record<string, any>',
      'type __NimblingsWritableVariables = Record<string, any>',
      'type __NimblingsSubgraphInitialVariables = Record<string, __NimblingsJsonValue>',
    ].join('\n')
  }
  const variablesByName = new Map(
    bindings.variables.map(variable => [variable.name, variable] as const),
  )
  const allNames = [...variablesByName.keys()]
  const readableNames = bindings.readableVariables ?? allNames
  const writableNames = bindings.writableVariables ?? allNames
  const targetType = bindings.targetVariables
    ? targetVariableMapType(bindings.targetVariables)
    : 'Record<string, __NimblingsJsonValue>'
  return [
    `type __NimblingsReadableVariables = ${variableMapType(readableNames, variablesByName)}`,
    `type __NimblingsWritableVariables = ${variableMapType(writableNames, variablesByName)}`,
    `type __NimblingsSubgraphInitialVariables = ${targetType}`,
  ].join('\n')
}

function targetVariableMapType(variables: readonly TypeScriptCompileVariable[]): string {
  if (variables.length === 0) return 'Record<string, never>'
  const entries = variables.map(
    variable => `${JSON.stringify(variable.name)}?: ${typeScriptTypeForVariable(variable)}`,
  )
  return `{ ${entries.join('; ')} }`
}

function variableMapType(
  names: readonly string[],
  variablesByName: ReadonlyMap<string, TypeScriptCompileVariable>,
): string {
  const entries = names.flatMap(name => {
    const variable = variablesByName.get(name)
    return variable
      ? [`${JSON.stringify(name)}: ${typeScriptTypeForVariable(variable)}`]
      : []
  })
  return entries.length > 0 ? `{ ${entries.join('; ')} }` : '{}'
}

function typeScriptTypeForVariable(variable: TypeScriptCompileVariable): string {
  if (variable.type === 'json') return '__NimblingsJsonValue'
  return variable.type
}

function typeScriptDiagnosticToRuntimeDiagnostic(
  diagnostic: ts.Diagnostic,
  snippetStartLine: number,
): TypeScriptDiagnostic {
  return {
    code: 'TYPESCRIPT_COMPILE_ERROR',
    severity: 'error',
    message: `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
    path:
      diagnostic.file && diagnostic.start !== undefined
        ? generatedSourcePath(diagnostic.file, diagnostic.start, snippetStartLine)
        : undefined,
  }
}

function policyDiagnostic(code: string, message: string, node: ts.Node, source: ts.SourceFile): TypeScriptDiagnostic {
  return {
    code,
    severity: 'error',
    message,
    path: sourcePath(source, node.getStart(source)),
  }
}

function generatedSourcePath(
  source: ts.SourceFile,
  position: number,
  snippetStartLine: number,
): Array<string | number> | undefined {
  if (source.fileName !== GENERATED_FILE_NAME) return undefined
  const lineAndCharacter = source.getLineAndCharacterOfPosition(position)
  const generatedLine = lineAndCharacter.line + 1
  return [
    'line',
    Math.max(1, generatedLine - snippetStartLine + 1),
    'column',
    lineAndCharacter.character + 1,
  ]
}

function sourcePath(source: ts.SourceFile, position: number): Array<string | number> {
  const lineAndCharacter = source.getLineAndCharacterOfPosition(position)
  return ['line', lineAndCharacter.line + 1, 'column', lineAndCharacter.character + 1]
}

function lineCount(value: string): number {
  return value.split('\n').length - 1
}
