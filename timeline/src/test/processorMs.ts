/**
 * The processor time `run` takes, in milliseconds, for a limit on how much work
 * something does. Time on the clock also counts what a busy machine makes the
 * run wait for others. It is the time of the whole process, which is this test
 * file's own (Vitest's `forks` pool); what `run` waits for is not counted.
 */
export async function processorMs(run: () => unknown): Promise<number> {
  const before = process.cpuUsage();
  await run();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}
