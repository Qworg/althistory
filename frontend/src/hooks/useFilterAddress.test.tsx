import { act, render } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter, NavigationType, Router, useLocation, useNavigate, type NavigateFunction, type Navigator, type To } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { useGlobalStore } from '@/stores/globalStore'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { VAEL, vael } from '@/test/fixtures/worldCalendars'
import { sessionDataPersistence } from '@/utils/persistence'
import { useFilterAddress } from './useFilterAddress'
import { useStoreInitialization } from './useStoreInitialization'

let address = ''
let go: NavigateFunction
/** The layout with the filter panel shut: nothing of the filters is on screen. */
function Layout() {
  useFilterAddress()
  const location = useLocation()
  const navigate = useNavigate()
  useEffect(() => {
    address = location.pathname + location.search
    go = navigate
  })
  return null
}
const open = (at: string) =>
  render(
    <MemoryRouter initialEntries={[at]}>
      <Layout />
    </MemoryRouter>
  )
const filters = () => useGlobalStore.getState().activeFilters

beforeEach(() => {
  localStorage.clear()
  useWorldCalendarStore.getState().setCalendar(null)
  useGlobalStore.setState({ activeFilters: useGlobalStore.getInitialState().activeFilters })
})

// #165: the address was read and written by the filter panel, which is shut by default.
describe('the filters in the address, with the panel shut', () => {
  it('apply as a link opens, in place of the filters kept from last time', () => {
    useGlobalStore.setState({ activeFilters: { ...filters(), actors: ['Someone'], arcLevels: [1] } })
    open('/timeline?search=lovelace&startDate=1843-11&confidence=0.4&event=e1')
    expect(filters()).toMatchObject({ searchQuery: 'lovelace', actors: [], arcLevels: [1], confidenceThreshold: 0.4 })
    expect(filters().dateRange!.start).toEqual(new Date('1843-11-01T00:00:00.000Z'))
    expect(address).toBe('/timeline?search=lovelace&startDate=1843-11&confidence=0.4&event=e1')
  })

  it('go when the filters are cleared, and do not come back', () => {
    open('/timeline?search=lovelace&event=e1')
    act(() => useGlobalStore.getState().clearFilters())
    expect(address).toBe('/timeline?event=e1')
    expect(filters().searchQuery).toBe('')
  })

  it('follow a filter set anywhere, to every view, and leave the view’s own keys', () => {
    open('/actor-perspective?actor=Ada')
    act(() => useGlobalStore.getState().setFilters({ ...filters(), targets: ['Smith, Kline', 'Bank'] }))
    expect(address).toBe('/actor-perspective?actor=Ada&targets=Smith%5C%2C+Kline%2CBank')
    act(() => void go('/causal-graph'))
    expect(address).toBe('/causal-graph?targets=Smith%5C%2C+Kline%2CBank')
    expect(filters().targets).toEqual(['Smith, Kline', 'Bank'])
  })

  it('read a comma inside a name as part of it', () => {
    open('/timeline?targets=Smith%5C%2C+Kline%2CBank')
    expect(filters().targets).toEqual(['Smith, Kline', 'Bank'])
  })

  it('stay as they are now when going Back', () => {
    open('/timeline?search=lovelace')
    act(() => void go('/causal-graph'))
    act(() => useGlobalStore.getState().clearFilters())
    act(() => void go(-1))
    expect(filters().searchQuery).toBe('')
    expect(address).toBe('/timeline')
  })

  it('apply when a link is followed inside the app', () => {
    open('/timeline?search=lovelace')
    act(() => void go('/timeline?actors=Ada,Babbage'))
    expect(filters()).toMatchObject({ searchQuery: '', actors: ['Ada', 'Babbage'] })
  })

  it('win over the saved session, which the app loads as it starts', () => {
    sessionDataPersistence.save({ lastActiveFilters: { ...filters(), searchQuery: 'saved' } })
    function App() {
      useStoreInitialization()
      return (
        <MemoryRouter initialEntries={['/timeline?search=linked']}>
          <Layout />
        </MemoryRouter>
      )
    }
    render(<App />)
    expect(filters().searchQuery).toBe('linked')
    expect(address).toBe('/timeline?search=linked')
  })

  it("in a world, are read by the world's rule once its calendar is known, and written as instants", () => {
    // "400" is no date of the world's: read as text it would be 400 CE.
    open('/timeline?startDate=400%20AR&endDate=400')
    act(() => useWorldCalendarStore.getState().setCalendar(VAEL))
    expect(filters().dateRange!.start).toEqual(vael(400, 0, 1))
    expect(filters().dateRange!.end).toEqual(new Date(NaN))

    act(() => useGlobalStore.getState().setFilters({ ...filters(), dateRange: { start: vael(312, 2, 1), end: new Date(NaN) } }))
    expect(new URLSearchParams(address.split('?')[1]).get('startDate')).toBe(vael(312, 2, 1).toISOString())
  })

  it('drop a value nothing can be read from, and keep the rest as it was written', () => {
    open('/timeline?confidence=abc&startDate=1843-11&event=e1')
    expect(address).toBe('/timeline?startDate=1843-11&event=e1')
    expect(filters().confidenceThreshold).toBe(0)
    act(() => void go('/timeline?confidence=7'))
    expect(address).toBe('/timeline')
  })

  it("drop an unreadable date only once the graph's calendar is known", () => {
    act(() => useWorldCalendarStore.getState().setCalendar(null, null))
    open('/timeline?startDate=400%20AR&endDate=soon')
    expect(new URLSearchParams(address.split('?')[1]).get('startDate')).toBe('400 AR')
    act(() => useWorldCalendarStore.getState().setCalendar(VAEL, 'g1'))
    expect(filters().dateRange!.start).toEqual(vael(400, 0, 1))
    const params = new URLSearchParams(address.split('?')[1])
    expect(params.get('startDate')).toBe('400 AR')
    expect(params.has('endDate')).toBe(false)
    act(() => useWorldCalendarStore.getState().setCalendar(null, null))
  })

  it('keep a letter typed while the address is still a letter behind (#170)', () => {
    // The browser's address, moved by hand: the router follows a write later.
    const writes: string[] = []
    const later = (to: To) => void writes.push(typeof to === 'string' ? to : (to.search ?? ''))
    const navigator = { push: later, replace: later, go: () => {}, createHref: String } as unknown as Navigator
    const at = (search: string) => (
      <Router location={{ pathname: '/timeline', search }} navigationType={NavigationType.Replace} navigator={navigator}>
        <Layout />
      </Router>
    )
    const type = (searchQuery: string) => act(() => useGlobalStore.getState().setFilters({ ...filters(), searchQuery }))

    const { rerender } = render(at(''))
    type('c')
    type('cl')
    expect(writes).toEqual(['?search=c', '?search=cl'])
    rerender(at('?search=c'))
    expect(filters().searchQuery).toBe('cl')
    type('cle')
    rerender(at('?search=cl'))
    rerender(at('?search=cle'))
    expect(filters().searchQuery).toBe('cle')
    // Seen and gone by: the same address again is a link followed.
    rerender(at('?search=c'))
    expect(filters().searchQuery).toBe('c')
  })

  it('writes nothing when there is nothing to say', () => {
    open('/actor-perspective?actor=Ada')
    expect(address).toBe('/actor-perspective?actor=Ada')
  })
})
