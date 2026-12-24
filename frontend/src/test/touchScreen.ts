import { vi } from 'vitest'

/** Media queries answered as asked, until `vi.unstubAllGlobals()`: everything else is false. */
export function stubMedia(holds: (query: string) => boolean): void {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: holds(query), media: query, addEventListener() {}, removeEventListener() {} }))
}

/** A phone: a finger for a pointer, and a narrow window. */
export const stubPhone = () => stubMedia((query) => query === '(pointer: coarse)' || query.includes('max-width'))
