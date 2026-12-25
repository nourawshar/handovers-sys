// Vitest setup: boot the real i18n instance so shared components render their real strings.
// The jsdom environment (see vitest.config.ts) supplies window / document / sessionStorage.
import '@/i18n'

/**
 * Node 26 ships its own `localStorage` global that is `undefined` unless the process is started
 * with --localstorage-file, and it shadows jsdom's Web Storage on globalThis (`window` is
 * globalThis in vitest's jsdom environment, so `window.localStorage` is undefined too). Give the
 * tests a real in-memory Storage for any store jsdom did not provide.
 */
class MemoryStorage implements Storage {
  private store = new Map<string, string>()

  get length(): number {
    return this.store.size
  }

  clear(): void {
    this.store.clear()
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) as string) : null
  }

  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.store.delete(key)
  }

  setItem(key: string, value: string): void {
    this.store.set(String(key), String(value))
  }
}

if (typeof window !== 'undefined') {
  for (const key of ['localStorage', 'sessionStorage'] as const) {
    let existing: Storage | undefined
    try {
      existing = window[key]
    } catch {
      existing = undefined
    }
    if (existing) continue
    const memory = new MemoryStorage()
    try {
      Object.defineProperty(globalThis, key, { value: memory, configurable: true, writable: true })
    } catch {
      /* nothing else to do — the tests would fail loudly on a missing storage */
    }
  }
}
