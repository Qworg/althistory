import { defineConfig } from 'vitest/config'
import { soakRepeats } from './src/test/soak'

/**
 * Every suite runs once per time zone. Historical dates are UTC instants and
 * nothing here may read the host's zone, but a stray `getFullYear()` or
 * `new Date('1843-11-20T00:00')` passes in UTC and fails west of it, so the
 * zones are the ones most likely to expose that:
 * - UTC, the control;
 * - America/Los_Angeles, west of Greenwich with daylight saving, and local
 *   mean time (-7:52:58) before 1883;
 * - Pacific/Kiritimati (+14) and Pacific/Pago_Pago (-11), the extremes, where
 *   a local midnight is a different UTC day;
 * - Asia/Kathmandu (+5:45), an offset that is not a whole hour.
 *
 * `src/test/zone.test.ts` checks that each project really runs in its zone.
 */
export const ZONES = ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kathmandu']

/**
 * FC_SCALE=20 is the soak: twenty times the property runs. It repeats every
 * project twenty times rather than lengthening every property twenty-fold,
 * because a property runs synchronously and holds its worker's event loop for
 * as long as it runs: one that runs past a minute (the worker's RPC timeout)
 * reports "Timeout calling onTaskUpdate" whatever its result, and twenty-fold
 * properties ran for up to four minutes. Each repetition draws fresh inputs (a
 * fresh seed; with FC_SEED, a seed derived from it, see src/test/soak.ts), so
 * the soak searches twenty times as much of the input space with every test its
 * usual length. FC_SCALE above 100 is refused.
 */
const repeats = soakRepeats(process.env.FC_SCALE)

export default defineConfig({
  test: {
    projects: ZONES.flatMap((zone) =>
      Array.from({ length: repeats }, (_, i) => ({
        test: {
          name: repeats === 1 ? zone : `${zone} (${i + 1} of ${repeats})`,
          include: ['src/**/*.test.ts'],
          setupFiles: ['src/test/setup.ts'],
          // Per project: projects do not inherit the root's test options.
          // The projects run side by side, each file's properties generate
          // world calendars (the slowest thing here), and a property that takes
          // 20 s alone takes twice that when every core is busy: 60 s is for
          // that contention, not for a hang, which the worker's own timeout
          // still catches.
          testTimeout: 60_000,
          // FC_REPEAT tells setup.ts which repetition this is, for FC_SEED.
          env: { TZ: zone, FC_REPEAT: String(i) },
        },
      }))
    ),
  },
})
