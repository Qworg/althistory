/**
 * The soak's settings (vitest.config.ts, setup.ts), as functions a test can
 * check.
 */

/** The most repetitions FC_SCALE may ask for: 100 is already five hundred projects. */
export const MAX_SCALE = 100

/** How many times FC_SCALE repeats every project: 1 when unset. */
export function soakRepeats(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 1
  const repeats = Number(raw)
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > MAX_SCALE) {
    throw new Error(
      `FC_SCALE must be a whole number from 1 to ${MAX_SCALE}, not "${raw}". ` +
        `It repeats every time-zone project that many times; FC_SCALE=20 is the usual soak.`
    )
  }
  return repeats
}

/**
 * The seed of one repetition when FC_SEED is set: FC_SEED for the first
 * (FC_REPEAT=0, as in a run without FC_SCALE), the next one for the second,
 * and so on, so the repetitions differ and the whole run still replays. A
 * failure prints the seed it ran with, and FC_SEED=<that seed> alone replays it.
 */
export function repeatSeed(seed: string | undefined, repeat: string | undefined): number | undefined {
  if (seed === undefined || seed.trim() === '') return undefined
  const base = Number(seed)
  if (!Number.isInteger(base)) throw new Error(`FC_SEED must be a whole number, the seed a failure printed, not "${seed}"`)
  const index = repeat === undefined || repeat === '' ? 0 : Number(repeat)
  return (base + index) | 0
}
