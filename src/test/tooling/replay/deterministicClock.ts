export type DeterministicClockInput = {
  now?: string | Date
  step_ms?: number
}

export type DeterministicClock = {
  nowIso(): string
  nowDate(): Date
  tick(steps?: number): string
  advanceBy(ms: number): string
  set(next: string | Date): string
  readonly step_ms: number
}

const DEFAULT_NOW = '2026-05-16T00:00:00.000Z'

let observer: ((clock: DeterministicClock) => DeterministicClock) | undefined
export function observeDeterministicClocks(next: typeof observer): () => void {
  const previous = observer
  observer = next
  return () => { observer = previous }
}

export function createDeterministicClock(input: DeterministicClockInput | string | Date = {}): DeterministicClock {
  const clock = createClock(input)
  return observer ? observer(clock) : clock
}

function createClock(input: DeterministicClockInput | string | Date): DeterministicClock {
  const options: DeterministicClockInput = typeof input === 'string' || input instanceof Date ? { now: input } : input
  let currentMs = parseDate(options.now ?? DEFAULT_NOW).getTime()
  const stepMs = options.step_ms ?? 1

  return {
    get step_ms() {
      return stepMs
    },
    nowIso() {
      return new Date(currentMs).toISOString()
    },
    nowDate() {
      return new Date(currentMs)
    },
    tick(steps = 1) {
      currentMs += stepMs * steps
      return new Date(currentMs).toISOString()
    },
    advanceBy(ms: number) {
      currentMs += ms
      return new Date(currentMs).toISOString()
    },
    set(next: string | Date) {
      currentMs = parseDate(next).getTime()
      return new Date(currentMs).toISOString()
    },
  }
}

function parseDate(value: string | Date): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid deterministic clock time: ${String(value)}`)
  }
  return date
}
