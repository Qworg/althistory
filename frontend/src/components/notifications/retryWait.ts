/** The wait of a refusal in words, fixed when it is asked: not a countdown. */
export function spokenRetryWait(retryAt: number | undefined): string {
  if (retryAt === undefined) return 'Try again in a moment.'
  const seconds = Math.ceil((retryAt - Date.now()) / 1000)
  if (seconds <= 0) return ''
  return `Try again in about ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`
}
