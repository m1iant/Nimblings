import { createHash } from 'node:crypto'

export type DeterministicIdSource = {
  next(prefix?: string): string
  peek(prefix?: string): string
  fork(namespace: string): DeterministicIdSource
  snapshot(): Readonly<Record<string, number>>
}

let observer: ((source: DeterministicIdSource, seed: string) => DeterministicIdSource) | undefined
/** Test capture only; ordinary factories retain their original seed and behavior. */
export function observeDeterministicIds(next: typeof observer): () => void {
  const previous = observer
  observer = next
  return () => { observer = previous }
}

export function createDeterministicIdSource(seed = 'nimblings-test'): DeterministicIdSource {
  const source = createSource(seed)
  return observer ? observer(source, seed) : source
}

function createSource(seed: string): DeterministicIdSource {
  const counters = new Map<string, number>()

  const buildId = (prefix = 'id', offset = 1): string => {
    const safePrefix = sanitizePrefix(prefix)
    const index = (counters.get(safePrefix) ?? 0) + offset
    const digest = createHash('sha256')
      .update(`${seed}:${safePrefix}:${index}`)
      .digest('hex')
      .slice(0, 12)
    return `${safePrefix}_${digest}`
  }

  return {
    next(prefix = 'id') {
      const safePrefix = sanitizePrefix(prefix)
      const id = buildId(safePrefix)
      counters.set(safePrefix, (counters.get(safePrefix) ?? 0) + 1)
      return id
    },
    peek(prefix = 'id') {
      return buildId(prefix)
    },
    fork(namespace: string) {
      return createSource(`${seed}:${namespace}`)
    },
    snapshot() {
      return Object.fromEntries([...counters.entries()].sort(([left], [right]) => left.localeCompare(right)))
    },
  }
}

function sanitizePrefix(prefix: string): string {
  const safePrefix = prefix
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')

  return safePrefix.length > 0 ? safePrefix : 'id'
}
