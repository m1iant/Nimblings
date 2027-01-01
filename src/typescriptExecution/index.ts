export {
  extractStaticTypeScriptVariableWrites,
  preflightAndCompileTypeScript,
} from './preflight'
export {
  runJsonQuerySync,
} from './query'
export {
  createTypeScriptExecutionService,
} from './service'
export {
  type TypeScriptCompileBindings,
  type TypeScriptDiagnostic,
  type TypeScriptExecutionKind,
  type TypeScriptExecutionService,
  type TypeScriptInputValue,
} from './types'

export { withNodeDirectories } from "./nodeChildProcess";
