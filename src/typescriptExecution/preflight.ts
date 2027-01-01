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

export function extractStaticTypeScriptVariableWrites(code: string): {
  names: string[]
  hasDynamicWrite: boolean
} {
  const sourceFile = ts.createSourceFile(
    '/nimblings-write-scan.ts',
    `async function __scan(ctx: any) {\n${code}\n}`,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  )
  const names = new Set<string>()
  let hasDynamicWrite = false

  type BindingKind = 'ctx' | 'variables' | 'writeFn' | 'other'
  const scopes: Array<Map<string, BindingKind>> = [new Map([['ctx', 'ctx']])]

  function lookupBinding(name: string): BindingKind | undefined {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const found = scopes[i]?.get(name)
      if (found !== undefined) return found
    }
    return undefined
  }

  function declareBinding(name: string, kind: BindingKind): void {
    scopes[scopes.length - 1]?.set(name, kind)
  }

  function isTransparentWrapper(
    node: ts.Node,
  ): node is ts.ParenthesizedExpression | ts.AsExpression | ts.TypeAssertion | ts.SatisfiesExpression | ts.NonNullExpression {
    return ts.isParenthesizedExpression(node)
      || ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node)
      || ts.isSatisfiesExpression(node)
      || ts.isNonNullExpression(node)
  }

  function unwrap(expr: ts.Expression): ts.Expression {
    let cur = expr
    while (isTransparentWrapper(cur)) {
      cur = cur.expression
    }
    return cur
  }

  function outermostWrapped(expr: ts.Expression): ts.Expression {
    let cur: ts.Expression = expr
    while (cur.parent && isTransparentWrapper(cur.parent) && cur.parent.expression === cur) {
      cur = cur.parent
    }
    return cur
  }

  function stringLiteralText(expr: ts.Expression): string | undefined {
    const inner = unwrap(expr)
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
      return inner.text
    }
    return undefined
  }

  function propertyNameText(name: ts.PropertyName): string | undefined {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
    if (ts.isComputedPropertyName(name)) return stringLiteralText(name.expression)
    return undefined
  }

  function isConstVarDeclaration(decl: ts.VariableDeclaration): boolean {
    const list = decl.parent
    return ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0
  }

  function isCtxExpr(expr: ts.Expression): boolean {
    const target = unwrap(expr)
    return ts.isIdentifier(target) && lookupBinding(target.text) === 'ctx'
  }

  function isVariablesReceiver(expr: ts.Expression): boolean {
    const target = unwrap(expr)
    if (ts.isIdentifier(target)) return lookupBinding(target.text) === 'variables'
    if (ts.isPropertyAccessExpression(target)) {
      return target.name.text === 'variables' && isCtxExpr(target.expression)
    }
    if (ts.isElementAccessExpression(target)) {
      return stringLiteralText(target.argumentExpression) === 'variables' && isCtxExpr(target.expression)
    }
    return false
  }

  function isWriteFnExpr(expr: ts.Expression): boolean {
    const target = unwrap(expr)
    if (ts.isIdentifier(target)) return lookupBinding(target.text) === 'writeFn'
    if (ts.isPropertyAccessExpression(target)) {
      return (target.name.text === 'set' || target.name.text === 'update') && isVariablesReceiver(target.expression)
    }
    if (ts.isElementAccessExpression(target)) {
      const prop = stringLiteralText(target.argumentExpression)
      return (prop === 'set' || prop === 'update') && isVariablesReceiver(target.expression)
    }
    return false
  }

  function bindUnknown(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) {
      declareBinding(name.text, 'other')
      return
    }
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) bindUnknown(el.name)
    }
  }

  function bindFromVariables(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) {
      declareBinding(name.text, 'variables')
      return
    }
    if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        if (el.dotDotDotToken) {
          if (ts.isIdentifier(el.name)) declareBinding(el.name.text, 'variables')
          else hasDynamicWrite = true
          continue
        }
        const key = el.propertyName
          ? propertyNameText(el.propertyName)
          : ts.isIdentifier(el.name) ? el.name.text : undefined
        if (key === undefined) {
          hasDynamicWrite = true
          bindUnknown(el.name)
        } else if (key === 'set' || key === 'update') {
          if (ts.isIdentifier(el.name)) declareBinding(el.name.text, 'writeFn')
          else hasDynamicWrite = true
        } else {
          bindUnknown(el.name)
        }
      }
      return
    }
    hasDynamicWrite = true
    bindUnknown(name)
  }

  function bindFromCtx(name: ts.BindingName): void {
    if (ts.isIdentifier(name)) {
      declareBinding(name.text, 'ctx')
      return
    }
    if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        if (el.dotDotDotToken) {
          if (ts.isIdentifier(el.name)) declareBinding(el.name.text, 'ctx')
          else hasDynamicWrite = true
          continue
        }
        const key = el.propertyName
          ? propertyNameText(el.propertyName)
          : ts.isIdentifier(el.name) ? el.name.text : undefined
        if (key === undefined) {
          hasDynamicWrite = true
          bindUnknown(el.name)
        } else if (key === 'variables') {
          bindFromVariables(el.name)
        } else {
          bindUnknown(el.name)
        }
      }
      return
    }
    bindUnknown(name)
  }

  function applyVarDeclarationBinding(decl: ts.VariableDeclaration): void {
    if (!decl.initializer || !isConstVarDeclaration(decl)) {
      bindUnknown(decl.name)
      return
    }
    if (isCtxExpr(decl.initializer)) {
      bindFromCtx(decl.name)
    } else if (isVariablesReceiver(decl.initializer)) {
      bindFromVariables(decl.name)
    } else if (isWriteFnExpr(decl.initializer)) {
      if (ts.isIdentifier(decl.name)) declareBinding(decl.name.text, 'writeFn')
      else {
        hasDynamicWrite = true
        bindUnknown(decl.name)
      }
    } else {
      bindUnknown(decl.name)
    }
  }

  function precollectBlockBindings(statements: readonly ts.Statement[]): void {
    const decls: ts.VariableDeclaration[] = []
    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) decls.push(decl)
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        declareBinding(stmt.name.text, 'other')
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        declareBinding(stmt.name.text, 'other')
      }
    }
    const current = scopes[scopes.length - 1]
    if (!current || decls.length === 0) return
    // Iterate to fixpoint so const aliases declared in any order within the block resolve before closures are visited.
    for (let pass = 0; pass < decls.length + 1; pass += 1) {
      const before = [...current.entries()].map(([k, v]) => `${k}:${v}`).join(',')
      for (const decl of decls) applyVarDeclarationBinding(decl)
      const after = [...current.entries()].map(([k, v]) => `${k}:${v}`).join(',')
      if (after === before) break
    }
  }

  function isValueIdentifierReference(id: ts.Identifier): boolean {
    const parent = id.parent
    if (!parent) return false
    if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false
    if (ts.isPropertyAssignment(parent) && parent.name === id) return false
    if (ts.isBindingElement(parent) && (parent.name === id || parent.propertyName === id)) return false
    if (ts.isVariableDeclaration(parent) && parent.name === id) return false
    if (ts.isParameter(parent) && parent.name === id) return false
    if (ts.isFunctionDeclaration(parent) && parent.name === id) return false
    if (ts.isFunctionExpression(parent) && parent.name === id) return false
    if (ts.isClassDeclaration(parent) && parent.name === id) return false
    if (ts.isClassExpression(parent) && parent.name === id) return false
    if (ts.isMethodDeclaration(parent) && parent.name === id) return false
    if (ts.isPropertyDeclaration(parent) && parent.name === id) return false
    if (ts.isGetAccessorDeclaration(parent) && parent.name === id) return false
    if (ts.isSetAccessorDeclaration(parent) && parent.name === id) return false
    if (ts.isLabeledStatement(parent) && parent.label === id) return false
    if (ts.isBreakOrContinueStatement(parent) && parent.label === id) return false
    if (ts.isEnumDeclaration(parent) && parent.name === id) return false
    if (ts.isEnumMember(parent) && parent.name === id) return false
    if (ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent)) return false
    return true
  }

  function recordWriteCall(call: ts.CallExpression): void {
    const firstArg = call.arguments[0]
    const literal = firstArg ? stringLiteralText(firstArg) : undefined
    if (literal !== undefined) {
      names.add(literal)
    } else {
      hasDynamicWrite = true
    }
  }

  // Allowlist soundness rule: every occurrence of `ctx`, `ctx.variables`, or a write method (`set`/`update`)
  // must appear in an explicitly safe parent position; any other usage (escapes, reassignments, spreads,
  // dynamic indexing, passing as callback/argument, default initializers, etc.) conservatively sets `hasDynamicWrite`.
  function checkAllowedUsage(expr: ts.Expression, kind: 'ctx' | 'variables' | 'writeFn'): void {
    const outer = outermostWrapped(expr)
    const parent = outer.parent
    if (!parent) {
      hasDynamicWrite = true
      return
    }
    if (kind === 'ctx') {
      if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) return
      if (
        ts.isElementAccessExpression(parent)
        && parent.expression === outer
        && stringLiteralText(parent.argumentExpression) !== undefined
      ) {
        return
      }
      if (ts.isVariableDeclaration(parent) && parent.initializer === outer && isConstVarDeclaration(parent)) return
      hasDynamicWrite = true
      return
    }
    if (kind === 'variables') {
      if (
        ts.isPropertyAccessExpression(parent)
        && parent.expression === outer
        && (parent.name.text === 'get' || parent.name.text === 'set' || parent.name.text === 'update')
      ) {
        return
      }
      if (ts.isElementAccessExpression(parent) && parent.expression === outer) {
        const prop = stringLiteralText(parent.argumentExpression)
        if (prop === 'get' || prop === 'set' || prop === 'update') return
      }
      if (ts.isVariableDeclaration(parent) && parent.initializer === outer && isConstVarDeclaration(parent)) return
      hasDynamicWrite = true
      return
    }
    // kind === 'writeFn'
    if (ts.isCallExpression(parent) && parent.expression === outer) {
      recordWriteCall(parent)
      return
    }
    if (
      ts.isVariableDeclaration(parent)
      && parent.initializer === outer
      && isConstVarDeclaration(parent)
      && ts.isIdentifier(parent.name)
    ) {
      return
    }
    hasDynamicWrite = true
  }

  function createsScope(node: ts.Node): boolean {
    return ts.isBlock(node)
      || ts.isCaseBlock(node)
      || ts.isFunctionLike(node)
      || ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isCatchClause(node)
  }

  function visit(node: ts.Node): void {
    // Class `extends <expr>` is evaluated at runtime even though TypeScript classifies ExpressionWithTypeArguments as a TypeNode.
    if (ts.isExpressionWithTypeArguments(node)) {
      const heritage = node.parent
      if (
        heritage
        && ts.isHeritageClause(heritage)
        && heritage.token === ts.SyntaxKind.ExtendsKeyword
        && ts.isClassLike(heritage.parent)
      ) {
        visit(node.expression)
      }
      return
    }
    // Skip purely compile-time type annotations (e.g., `typeof ctx.variables`).
    if (ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return

    // Do not push a shadowing scope for the synthetic `__scan(ctx)` wrapper itself.
    const isSyntheticWrapper = ts.isFunctionDeclaration(node) && node.name?.text === '__scan'
    const pushed = !isSyntheticWrapper && createsScope(node)
    if (pushed) {
      scopes.push(new Map())
      if (ts.isFunctionLike(node)) {
        for (const param of node.parameters) bindUnknown(param.name)
      } else if (ts.isCatchClause(node) && node.variableDeclaration) {
        bindUnknown(node.variableDeclaration.name)
      }
    }

    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      precollectBlockBindings(node.statements)
    } else if (ts.isCaseBlock(node)) {
      const statements: ts.Statement[] = []
      for (const clause of node.clauses) statements.push(...clause.statements)
      precollectBlockBindings(statements)
    }

    if (ts.isVariableDeclaration(node) && (!node.parent?.parent || !ts.isVariableStatement(node.parent.parent))) {
      // Handle declarations outside block statement lists (e.g. for-loop headers).
      applyVarDeclarationBinding(node)
    }

    if (ts.isIdentifier(node) && isValueIdentifierReference(node)) {
      const binding = lookupBinding(node.text)
      if (binding === 'ctx' || binding === 'variables' || binding === 'writeFn') {
        checkAllowedUsage(node, binding)
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === 'variables' && isCtxExpr(node.expression)) {
        checkAllowedUsage(node, 'variables')
      } else if ((node.name.text === 'set' || node.name.text === 'update') && isVariablesReceiver(node.expression)) {
        checkAllowedUsage(node, 'writeFn')
      }
    } else if (ts.isElementAccessExpression(node)) {
      const prop = stringLiteralText(node.argumentExpression)
      if (prop === 'variables' && isCtxExpr(node.expression)) {
        checkAllowedUsage(node, 'variables')
      } else if ((prop === 'set' || prop === 'update') && isVariablesReceiver(node.expression)) {
        checkAllowedUsage(node, 'writeFn')
      }
    }

    ts.forEachChild(node, visit)
    if (pushed) scopes.pop()
  }

  visit(sourceFile)
  return { names: [...names], hasDynamicWrite }
}
