import { useEffect, useRef } from 'react'
import { useLocation, useNavigationType, useSearchParams } from 'react-router'
import { FILTER_URL_KEYS, filtersEqual, filtersFromUrl, filtersToUrl } from '@/components/filters/filterUtils'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendar, useWorldCalendarStore } from '@/stores/worldCalendarStore'
import type { FilterState } from '@/types'

/** The keys that hold dates, which a world's calendar reads. */
const DATE_KEYS: ReadonlySet<string> = new Set(['startDate', 'endDate'])

/** What an address says of the filters, as one text to compare. */
const filterPart = (params: URLSearchParams) =>
  FILTER_URL_KEYS.filter((key) => params.get(key))
    .map((key) => `${key}=${encodeURIComponent(params.get(key)!)}`)
    .join('&')

/**
 * Keeps the filters and the address equal, whether or not the filter panel is
 * open: a link with filters applies them as the app opens, and a filter set or
 * cleared anywhere (the panel, a chip, Shift+R) is in the address at once, on
 * every view. Only the filters' own keys are touched: the rest of the query
 * belongs to the view (`?actor=` on the actor view, `?event=` on the timeline).
 *
 * The filters are one set for all views, so going Back to a view keeps the
 * filters as they are now rather than bringing old ones back.
 *
 * Mount once, at the layout.
 */
export function useFilterAddress(): void {
  const [searchParams, setSearchParams] = useSearchParams()
  const { pathname } = useLocation()
  const navigation = useNavigationType()
  const filters = useGlobalStore((state) => state.activeFilters)
  const calendar = useWorldCalendar()
  // Whether the open graph's calendar is known: until then a world's dates cannot be read.
  const calendarKnown = useWorldCalendarStore((state) => state.owner !== null)

  /** The address last read, the filters it gave, and the address without what could not be read. */
  const read = useRef<{ part: string; filters: FilterState; cleaned: string } | null>(null)
  /**
   * The filter parts this hook wrote, from the one the address shows to the
   * last. The address follows a write after a moment: while someone types, it
   * can still be a letter behind, and read as a link it took that letter back.
   */
  const written = useRef<string[]>([])
  const opened = useRef(false)

  useEffect(() => {
    const { activeFilters: now, setFilters } = useGlobalStore.getState()
    const part = filterPart(searchParams)
    const first = !opened.current
    opened.current = true

    const wasRead = read.current !== null && (read.current.part === part || read.current.cleaned === part)
    const landed = written.current.lastIndexOf(part)
    if (landed > 0) written.current = written.current.slice(landed)
    const known = landed >= 0 || wasRead
    const fromLink = part !== '' && !known && (first || navigation !== 'POP')
    // A link's dates are read again when the graph's calendar arrives ("400 AR"
    // means nothing before it), while the filters are still the link's.
    const again = wasRead && read.current!.filters === now
    if (fromLink || again) {
      const next = filtersFromUrl(searchParams, now, calendar)
      const same = filtersEqual(next, now)
      if (!same) setFilters(next)
      // What names no filter ("confidence=abc") does not stay in the address as if it did.
      const says = filtersToUrl(next, calendar)
      const unreadable = FILTER_URL_KEYS.filter((key) => searchParams.get(key) && !says.has(key) && (calendarKnown || !DATE_KEYS.has(key)))
      const kept = new URLSearchParams(searchParams)
      for (const key of unreadable) kept.delete(key)
      read.current = { part, filters: same ? now : next, cleaned: filterPart(kept) }
      if (unreadable.length > 0) setSearchParams(kept, { replace: true })
      return
    }

    const wanted = filtersToUrl(now, calendar)
    if (filterPart(wanted) === part) return
    written.current = [...written.current, filterPart(wanted)]
    read.current = null
    const next = new URLSearchParams(searchParams)
    for (const key of FILTER_URL_KEYS) next.delete(key)
    wanted.forEach((value, key) => next.set(key, value))
    setSearchParams(next, { replace: true })
  }, [filters, calendar, calendarKnown, searchParams, pathname, navigation, setSearchParams])
}
