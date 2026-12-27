/**
 * The processor time `run` takes, in milliseconds: how much work it does, which
 * a busy machine does not change as it does the time on the clock.
 */
export function processorMs(run: () => void): number {
  const before = process.cpuUsage()
  run()
  const { user, system } = process.cpuUsage(before)
  return (user + system) / 1000
}
