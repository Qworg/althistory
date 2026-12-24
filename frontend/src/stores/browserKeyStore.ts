/**
 * What the app knows of the key this browser sends: its name, permissions,
 * graphs and expiry as the server gives them for the key itself (`/keys/me`),
 * and whether the server has refused it. Never the key.
 *
 * `info` is null until the server has answered, and where it cannot (no key,
 * the in-browser demo, an older server). Nothing is held back then: the server
 * decides, and says so.
 */

import { create } from 'zustand'
import { apiClient } from '@/services/api'
import { currentApiKey, isCurrentKeyRefused } from '@/services/currentApiKey'
import type { ApiKey } from '@/types'

interface BrowserKeyState {
  info: ApiKey | null
  refused: boolean
  /** Whether the "This browser's key" dialog is open. */
  dialogOpen: boolean
  setDialogOpen: (open: boolean) => void
  /** Ask the server about the key. */
  refresh: () => Promise<void>
}

/** Counts the questions, so that a late answer about an earlier key is dropped. */
let asked = 0

export const useBrowserKeyStore = create<BrowserKeyState>((set) => ({
  info: null,
  refused: false,
  dialogOpen: false,
  setDialogOpen: (dialogOpen) => set({ dialogOpen }),
  refresh: async () => {
    const question = ++asked
    if (!currentApiKey()) {
      set({ info: null, refused: false })
      return
    }
    try {
      const info = await apiClient.keys.getMe()
      // A stand-in for the API (the demo's, a test's) may answer with something else.
      if (question === asked) set({ info: Array.isArray(info?.permissions) ? info : null, refused: false })
    } catch (error) {
      if (question !== asked) return
      const status = (error as { status?: unknown }).status
      // Not reached: what was known of the key still holds.
      if (status === 0 || status === 429 || (typeof status === 'number' && status >= 500)) return
      set({ info: null, refused: isCurrentKeyRefused() })
    }
  },
}))
