import { useEffect } from 'react'
import type { ViewMode } from '@/types'
import { useActiveGraph } from './useGraphs'
import { isViewPath, viewModeForPath } from './useViewShortcuts'

/** What each view is called, in the page's title and as the name of its region. */
const VIEW_NAMES: Record<ViewMode, string> = {
  timeline: 'Timeline',
  causal: 'Causal Graph',
  'actor-perspective': 'Actor Perspective',
}

export function viewNameForPath(pathname: string): string {
  return isViewPath(pathname) ? VIEW_NAMES[viewModeForPath(pathname)] : 'Page not found'
}

/** The page's title names the view and the graph: "Causal Graph · The Engine Age · althistory". */
export function useDocumentTitle(pathname: string): void {
  const { data: graph } = useActiveGraph()
  const name = isViewPath(pathname) ? graph?.name : undefined
  const title = [viewNameForPath(pathname), name, 'althistory'].filter(Boolean).join(' · ')
  useEffect(() => {
    document.title = title
  }, [title])
}
