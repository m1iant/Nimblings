import type {
  SessionDbRef,
  StorageTransaction,
  StorageReader,
  StorageTransactionHooks,
} from './types'
import type {
  SqliteDatabase,
} from './sqlite/driverTypes'

type TransactionMode = 'deferred' | 'immediate'

type ConnectionTransactionPhase = 'idle' | 'callback' | 'before_commit'

type ConnectionTransactionState = {
  phase: ConnectionTransactionPhase
  activeScope?: TransactionHookScope
}

type TransactionHookScope = {
  state: ConnectionTransactionState
  lifecycle: object
  session: SessionDbRef
  parent?: TransactionHookScope
  beforeCommit: Array<() => void>
  afterCommit: Array<() => void>
  afterRollback: Array<() => void>
  acceptingHooks: boolean
}

export type StorageTransactionAuthority = {
  lifecycle: object
  session: SessionDbRef
}

const connectionStateBySqlite = new WeakMap<SqliteDatabase, ConnectionTransactionState>()
const scopeByTransactionView = new WeakMap<StorageTransaction, TransactionHookScope>()
const commitPhaseReentryError =
  'Cannot start a storage transaction on this SQLite connection during the before_commit phase.'

export function runConnectionStorageTransaction<T>(
  sqlite: SqliteDatabase,
  session: SessionDbRef,
  mode: TransactionMode,
  fn: (tx: StorageTransaction) => T,
): T {
  const state = connectionTransactionState(sqlite)
  if (state.phase === 'before_commit') {
    throw new Error(commitPhaseReentryError)
  }
  const parentScope = state.activeScope
  const scope: TransactionHookScope = {
    state,
    lifecycle: parentScope?.lifecycle ?? {},
    session,
    parent: parentScope,
    beforeCommit: [],
    afterCommit: [],
    afterRollback: [],
    acceptingHooks: true,
  }
  const tx: StorageTransaction = {
    sqlite,
    session,
    registerTransactionHooks(hooks: StorageTransactionHooks) {
      if (!scope.acceptingHooks) {
        throw new Error('Storage transaction lifecycle is no longer active.')
      }
      if (hooks.before_commit) scope.beforeCommit.push(hooks.before_commit)
      if (hooks.after_commit) scope.afterCommit.push(hooks.after_commit)
      if (hooks.after_rollback) scope.afterRollback.push(hooks.after_rollback)
    },
  }
  scopeByTransactionView.set(tx, scope)

  const transaction = sqlite.transaction(() => {
    const previousScope = state.activeScope
    const previousPhase = state.phase
    if (previousScope !== parentScope) {
      throw new Error('Storage transaction connection stack changed unexpectedly.')
    }
    const expectedPhase = parentScope ? 'callback' : 'idle'
    if (previousPhase !== expectedPhase) {
      throw new Error('Storage transaction connection phase changed unexpectedly.')
    }
    state.activeScope = scope
    state.phase = 'callback'
    try {
      const result = fn(tx)
      scope.acceptingHooks = false
      if (!parentScope) runBeforeCommitHooks(scope)
      return result
    } finally {
      state.activeScope = previousScope
      state.phase = previousPhase
    }
  })

  let result: T
  try {
    result = mode === 'immediate' ? transaction.immediate() : transaction()
  } catch (error) {
    scope.acceptingHooks = false
    runTransactionHooks([...scope.afterRollback].reverse(), true)
    throw error
  }

  if (parentScope) {
    mergeTransactionScope(parentScope, scope)
    return result
  }
  runTransactionHooks(scope.afterCommit)
  return result
}

export function getStorageTransactionAuthority(
  tx: StorageReader,
): StorageTransactionAuthority | undefined {
  const scope = scopeByTransactionView.get(tx)
  if (!scope) return undefined
  return {
    lifecycle: scope.lifecycle,
    session: scope.session,
  }
}

function connectionTransactionState(sqlite: SqliteDatabase): ConnectionTransactionState {
  let state = connectionStateBySqlite.get(sqlite)
  if (!state) {
    state = { phase: 'idle' }
    connectionStateBySqlite.set(sqlite, state)
  }
  return state
}

function runBeforeCommitHooks(scope: TransactionHookScope): void {
  if (scope.state.phase !== 'callback') {
    throw new Error('Storage transaction before_commit phase started unexpectedly.')
  }
  scope.state.phase = 'before_commit'
  try {
    runTransactionHooks(scope.beforeCommit)
  } finally {
    scope.state.phase = 'callback'
  }
}

function mergeTransactionScope(parent: TransactionHookScope, child: TransactionHookScope): void {
  if (!parent.acceptingHooks) {
    throw new Error('Parent storage transaction lifecycle is no longer active.')
  }
  parent.beforeCommit.push(...child.beforeCommit)
  parent.afterCommit.push(...child.afterCommit)
  parent.afterRollback.push(...child.afterRollback)
}

function runTransactionHooks(hooks: ReadonlyArray<() => void>, bestEffort = false): void {
  let firstError: unknown
  for (const hook of hooks) {
    try {
      hook()
    } catch (error) {
      firstError ??= error
    }
  }
  if (!bestEffort && firstError !== undefined) throw firstError
}
