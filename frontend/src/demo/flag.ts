/**
 * True only in the GitHub Pages demo build (`npm run build:demo`), where the
 * API is answered in the browser by `./server.ts` instead of the backend.
 * Vite inlines the value, so in every other build the demo code is dead and
 * left out of the bundle.
 */
export const DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true'

/** Heads what the demo refuses, in a notice, a note and a tooltip alike. */
export const NOT_IN_DEMO_TITLE = 'Not available in the demo'

/** The code of the refusal the demo's API gives (`server.ts`). */
export const DEMO_UNSUPPORTED = 'DEMO_UNSUPPORTED'

/** What a control for something the demo cannot do is held back with (`gated`). */
export const NOT_IN_DEMO = {
  allowed: false,
  reason: `${NOT_IN_DEMO_TITLE}: it needs the althistory server.`,
} as const

/** The same for an older version of a graph: the demo has each graph's contents at its newest version alone. */
export const VERSION_NOT_IN_DEMO = {
  allowed: false,
  reason: `${NOT_IN_DEMO_TITLE}: it holds only the newest version of a graph.`,
} as const

/** Where the demo sends people who want the real thing. */
export const REPO_URL = 'https://github.com/Qworg/althistory'

/** sessionStorage key of the demo's edits; clearing it resets the demo. */
export const DEMO_STATE_KEY = 'althistory-demo'

/** The example branch in the recording, which `?start=branch` opens on. */
export const DEMO_BRANCH_GRAPH_ID = 'graph_clerks_prevail'

/** The example's main history, which `?start=main` opens on. */
export const DEMO_MAIN_GRAPH_ID = 'graph_engine_age'

/** The invented world in the recording, with its own calendar, which `?start=world` opens on. */
export const DEMO_WORLD_GRAPH_ID = 'graph_vael'

/** Deep time in the recording, 252 million years on one axis, which `?start=deep` opens on. */
export const DEMO_DEEP_GRAPH_ID = 'graph_deep_time'
