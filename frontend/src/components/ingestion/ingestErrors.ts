import { APIError } from '@/services/api'

export type IngestSource = 'wikipedia' | 'wikidata' | 'text' | 'import'

/** What the review step shows when an extraction or import fails. */
export interface IngestErrorView {
  /** Plain words: what went wrong and what to do next. */
  message: string
  /** The server's own wording and status, for a "Details" disclosure. */
  detail?: string
  /** Whether pasting the text instead would get round it (a fetch failed). */
  offerText: boolean
  /** An earlier import may have written: offer to import again. */
  confirmReimport?: boolean
}

const REMOTE: Partial<Record<IngestSource, string>> = { wikipedia: 'Wikipedia', wikidata: 'Wikidata' }

/**
 * Turn a failed ingestion request into something a researcher can act on.
 *
 * The wizard used to show the server's message as it came, so a Wikipedia
 * fetch that failed on the server read "Internal server error": no cause, no
 * next step, and nothing to say the Text tab works without the network.
 */
export function describeIngestError(error: unknown, source: IngestSource): IngestErrorView {
  const status = error instanceof APIError ? error.status : undefined
  const serverText = error instanceof Error ? error.message : undefined
  const detail = serverText ? `${status ? `${status}: ` : ''}${serverText}` : undefined
  const remote = REMOTE[source]

  if (status === 0) {
    return {
      message:
        source === 'import'
          ? "Couldn't reach the althistory server during the import, so it may have been written. Look in the graph before you try again."
          : "Couldn't reach the althistory server. Check that it is running and try again.",
      detail,
      offerText: false,
    }
  }
  if (status === 401 || status === 403) {
    return {
      message:
        // The client words a refusal of the key by what it lacks; anything else
        // refused (a graph it may not use) is in the server's own words.
        serverText || (status === 401 ? 'The server needs an API key for this.' : 'This browser’s key may not do this.'),
      offerText: false,
    }
  }
  if (status === 409 && serverText?.includes('may already have been imported')) {
    return {
      message:
        'This review may already have been imported: the server stopped during its import. Look in the graph before you import it again.',
      detail,
      offerText: false,
      confirmReimport: true,
    }
  }
  if (status === 429) {
    return { message: 'Too many requests in a short time. Wait a minute, then try again.', detail, offerText: false }
  }
  if (status === 503 && remote) {
    return {
      message: `${remote} is limiting how fast pages can be fetched. Wait a minute and try again, or lower the page count.`,
      detail,
      offerText: false,
    }
  }
  if (status === 404 && remote) {
    return {
      message: `${remote} has nothing at that address. Check the URL or title, or paste the text into the Text tab.`,
      detail,
      offerText: true,
    }
  }
  if (status !== undefined && status >= 400 && status < 500) {
    // Validation: the server names the field, which is the useful part.
    return { message: serverText ?? 'The request was not accepted. Check the fields and try again.', offerText: false }
  }
  // Only a gateway's answer says the other service was the trouble.
  if (remote && (status === 502 || status === 504 || status === undefined)) {
    return {
      message: `The server couldn't fetch from ${remote}. It may be offline or unable to reach the internet. Paste the article's text into the Text tab instead, or try again later.`,
      detail,
      offerText: true,
    }
  }
  return {
    message:
      source === 'import'
        ? 'The import did not finish and may have been written. Your review is kept: look in the graph before you try again.'
        : 'The extraction failed on the server. Try again; if it keeps failing, try a shorter passage or a narrower request.',
    detail,
    offerText: false,
  }
}
