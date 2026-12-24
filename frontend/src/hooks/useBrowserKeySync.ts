/**
 * Keeps what the app knows of its key current. Mount once, at the layout.
 *
 * The server is asked at the start, when the key changes, when it refuses
 * something for want of a permission (the key was narrowed meanwhile), and when
 * the person comes back to the tab after a while.
 */

import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { clearTabOwnChoice } from '@/services/activeGraph'
import { announceBrowserKey, isCurrentKeyRefused, onBrowserKeyEvent, onOtherTabsKeyChange } from '@/services/currentApiKey'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { useLiveChangesStore } from '@/stores/liveChangesStore'

/** How long an answer is good for before coming back to the tab asks again. */
const FRESH_MS = 60_000
/** At most one question in this long for refusals, which come in bursts. */
const DENIED_PAUSE_MS = 5_000

export function useBrowserKeySync(): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    let askedAt = 0
    const ask = () => {
      askedAt = Date.now()
      void useBrowserKeyStore.getState().refresh()
    }
    ask()

    const stopHearing = onBrowserKeyEvent((event) => {
      if (event === 'refused') useBrowserKeyStore.setState({ refused: true })
      else if (event === 'changed') {
        useBrowserKeyStore.setState({ info: null, refused: isCurrentKeyRefused() })
        // The live feed's socket was opened with the key before.
        useLiveChangesStore.getState().retry()
        ask()
      } else if (event === 'accepted') {
        // What was held back while the key was refused is read now.
        useBrowserKeyStore.setState({ refused: false })
        useLiveChangesStore.getState().retry()
        void queryClient.invalidateQueries()
      } else if (Date.now() - askedAt > DENIED_PAUSE_MS) ask()
    })
    const stopWatching = onOtherTabsKeyChange(() => {
      clearTabOwnChoice()
      announceBrowserKey('changed')
      void queryClient.resetQueries()
    })
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - askedAt > FRESH_MS) ask()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      stopHearing()
      stopWatching()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [queryClient])
}
