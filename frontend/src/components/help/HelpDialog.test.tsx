import { describe, it, expect, beforeEach, vi } from 'vitest'
import { screen, fireEvent, within, act } from '@testing-library/react'
import { axe } from 'vitest-axe'
import { renderWithProviders } from '../../test/utils'
import { MainLayout } from '@/components/layout/MainLayout'
import { HelpDialog } from './HelpDialog'
import { useHelpShortcut, isTypingTarget } from './useHelpShortcut'
import { useGlobalStore } from '@/stores/globalStore'
import { useHelpStore } from './helpStore'
import { SHORTCUTS, SHORTCUT_SCOPES, LAYOUT_LABELS, formatCombo } from './shortcuts'
import { GLOSSARY, filterGlossary } from './glossary'
import { LAYOUT_SHORTCUTS, ACTION_SHORTCUTS } from '@/utils/layoutManagerUtils'
import { VIEW_SHORTCUT_CONFIGS } from '@/hooks/useViewShortcuts'
import { answerShellReads } from '@/test/apiStubs'
import { stubPhone } from '@/test/touchScreen'
import { READS, setBrowserKey } from '@/test/browserKey'

/** The dialog plus the `?` listener, without the rest of the layout. */
function HelpHarness() {
  useHelpShortcut()
  return (
    <>
      <input aria-label="Some field" />
      <textarea aria-label="Some notes" />
      <div contentEditable suppressContentEditableWarning data-testid="editable">
        <span data-testid="editable-child">text</span>
      </div>
      <HelpDialog />
    </>
  )
}

const pressQuestionMark = (target: Element | Document = document.body) =>
  fireEvent.keyDown(target, { key: '?', shiftKey: true })

const getHelpDialog = () => screen.getByRole('dialog', { name: 'Help & reference' })
const queryHelpDialog = () => screen.queryByRole('dialog', { name: 'Help & reference' })

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  answerShellReads()
})

describe('Help & reference', () => {
  beforeEach(() => {
    useHelpStore.setState({ isOpen: false, tab: 'shortcuts' })
  })

  describe('opening', () => {
    it('opens on ? pressed outside a text field', () => {
      renderWithProviders(<HelpHarness />)
      expect(queryHelpDialog()).not.toBeInTheDocument()

      pressQuestionMark()

      expect(getHelpDialog()).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'Keyboard shortcuts' })).toHaveAttribute('aria-selected', 'true')
    })

    it('does not open when ? is typed into an input, textarea or contenteditable', () => {
      renderWithProviders(<HelpHarness />)

      pressQuestionMark(screen.getByRole('textbox', { name: 'Some field' }))
      pressQuestionMark(screen.getByRole('textbox', { name: 'Some notes' }))
      pressQuestionMark(screen.getByTestId('editable'))
      pressQuestionMark(screen.getByTestId('editable-child'))

      expect(queryHelpDialog()).not.toBeInTheDocument()
    })

    it('ignores ? with Ctrl, Alt or Meta held', () => {
      renderWithProviders(<HelpHarness />)

      fireEvent.keyDown(document.body, { key: '?', ctrlKey: true })
      fireEvent.keyDown(document.body, { key: '?', altKey: true })
      fireEvent.keyDown(document.body, { key: '?', metaKey: true })

      expect(queryHelpDialog()).not.toBeInTheDocument()
    })

    it('does not open over another modal dialog', () => {
      renderWithProviders(
        <>
          <HelpHarness />
          <div role="dialog" aria-modal="true" aria-label="Other dialog" />
        </>
      )

      pressQuestionMark()

      expect(queryHelpDialog()).not.toBeInTheDocument()
    })

    it('is mounted by MainLayout: ? and the header button both open it', () => {
      renderWithProviders(
        <MainLayout>
          <div>content</div>
        </MainLayout>
      )
      expect(queryHelpDialog()).not.toBeInTheDocument()

      pressQuestionMark()
      expect(getHelpDialog()).toBeInTheDocument()

      fireEvent.click(within(getHelpDialog()).getByRole('button', { name: 'Close modal' }))
      expect(queryHelpDialog()).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: /^Help: keyboard shortcuts/ }))
      expect(getHelpDialog()).toBeInTheDocument()
      // Mounted once, not once per entry point.
      expect(screen.getAllByRole('dialog', { name: 'Help & reference' })).toHaveLength(1)
    })
  })

  describe('closing and key containment', () => {
    it('closes on Escape', () => {
      renderWithProviders(<HelpHarness />)
      pressQuestionMark()

      fireEvent.keyDown(screen.getByRole('tab', { name: 'Keyboard shortcuts' }), { key: 'Escape' })

      expect(queryHelpDialog()).not.toBeInTheDocument()
    })

    it('keeps keys pressed inside the dialog from reaching document-level shortcuts', () => {
      const documentListener = vi.fn()
      document.addEventListener('keydown', documentListener)
      try {
        renderWithProviders(<HelpHarness />)
        act(() => useHelpStore.getState().openHelp())

        fireEvent.keyDown(screen.getByRole('tab', { name: 'Keyboard shortcuts' }), { key: 'f' })
        fireEvent.keyDown(screen.getByRole('tab', { name: 'Keyboard shortcuts' }), { key: 'Escape' })

        expect(documentListener).not.toHaveBeenCalled()
      } finally {
        document.removeEventListener('keydown', documentListener)
      }
    })
  })

  describe('tabs', () => {
    it('switches tabs with the arrow keys, Home and End, and moves focus', () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp())

      const shortcutsTab = screen.getByRole('tab', { name: 'Keyboard shortcuts' })
      const glossaryTab = screen.getByRole('tab', { name: 'Glossary' })
      expect(screen.getByRole('tablist', { name: 'Help sections' })).toBeInTheDocument()
      expect(shortcutsTab).toHaveAttribute('tabindex', '0')
      expect(glossaryTab).toHaveAttribute('tabindex', '-1')

      shortcutsTab.focus()
      fireEvent.keyDown(shortcutsTab, { key: 'ArrowRight' })
      const pointerTab = screen.getByRole('tab', { name: 'Mouse' })
      expect(pointerTab).toHaveFocus()
      fireEvent.keyDown(pointerTab, { key: 'ArrowRight' })
      expect(glossaryTab).toHaveAttribute('aria-selected', 'true')
      expect(glossaryTab).toHaveFocus()
      expect(screen.getByRole('tabpanel', { name: 'Glossary' })).toBeVisible()
      expect(screen.queryByRole('tabpanel', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument()

      // Wraps around.
      fireEvent.keyDown(glossaryTab, { key: 'ArrowRight' })
      expect(shortcutsTab).toHaveAttribute('aria-selected', 'true')
      expect(shortcutsTab).toHaveFocus()

      fireEvent.keyDown(shortcutsTab, { key: 'ArrowLeft' })
      expect(glossaryTab).toHaveAttribute('aria-selected', 'true')

      fireEvent.keyDown(glossaryTab, { key: 'Home' })
      expect(shortcutsTab).toHaveAttribute('aria-selected', 'true')

      fireEvent.keyDown(shortcutsTab, { key: 'End' })
      expect(glossaryTab).toHaveAttribute('aria-selected', 'true')
    })

    it('says how to switch single-key shortcuts off, and which ones are off', () => {
      const preferences = useGlobalStore.getState().userPreferences
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp())
      expect(getHelpDialog()).toHaveTextContent('switch single-key shortcuts off in Settings')
      const row = (text: string) => screen.getByText(text).closest('li')
      expect(row('Create an event')).toHaveTextContent('E')

      act(() => useGlobalStore.setState({ userPreferences: { ...preferences, accessibility: { ...preferences.accessibility, singleKeyShortcuts: false } } }))
      expect(getHelpDialog()).toHaveTextContent('Single-key shortcuts are off')
      expect(row('Create an event')).toHaveTextContent('Create an eventOff')
      expect(row('Switch to the Causal Graph view')?.querySelectorAll('[data-combo]')).toHaveLength(1)
      expect(row('Redo')?.querySelectorAll('[data-combo]')).toHaveLength(3)
      // Only while the canvas has the focus, so it is not switched off.
      expect(row('Reset the zoom')).not.toHaveTextContent('Off')
      act(() => useGlobalStore.setState({ userPreferences: preferences }))
      // And `?` itself does nothing while they are off (keyboardShortcuts.test.ts).
    })

    it('puts what a finger does first on a touch screen, and nowhere else (#182)', () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp())
      expect(screen.queryByRole('region', { name: 'Touch' })).not.toBeInTheDocument()
      act(() => useHelpStore.getState().closeHelp())

      stubPhone()
      try {
        act(() => useHelpStore.getState().openHelp())
        const headings = within(screen.getByRole('tabpanel')).getAllByRole('heading').map((heading) => heading.textContent)
        expect(headings[0]).toBe('Touch')
        expect(screen.getByRole('region', { name: 'Touch' })).toHaveTextContent('Scroll the pageSwipe up or down, also over the timeline')
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('says what the mouse does, and to a key that only reads nothing it may not do', () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp('pointer'))
      const panel = screen.getByRole('tabpanel', { name: 'Mouse' })
      expect(panel).toHaveTextContent('Add an eventDouble-click an empty place')
      expect(panel).toHaveTextContent('Make an arcShift+drag across a stretch')
      expect(panel).toHaveTextContent('Edit, delete, branch from it, and moreRight-click it')

      act(() => setBrowserKey(READS))
      expect(panel).not.toHaveTextContent('Double-click')
      expect(panel).toHaveTextContent('Open its menuRight-click it')
      expect(panel).not.toHaveTextContent('Edit, delete')
      act(() => setBrowserKey(null))
    })

    it('names the other ways in: the command line, the API and the MCP server', () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp())
      for (const [name, path] of [
        ['command line', 'timeline/src/cli/README.md'],
        ['HTTP API', 'docs/api-integration.md'],
        ['MCP server for AI agents', 'docs/mcp-agent-guide.md'],
      ] as const) {
        expect(screen.getByRole('link', { name })).toHaveAttribute('href', expect.stringContaining(path))
      }
    })

    it('lists shortcuts grouped by scope, with keys as <kbd>', () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp())

      const panel = screen.getByRole('tabpanel', { name: 'Keyboard shortcuts' })
      for (const scope of SHORTCUT_SCOPES) {
        expect(within(panel).getByRole('heading', { name: scope.title })).toBeInTheDocument()
      }
      const anywhere = within(panel).getByRole('region', { name: 'Anywhere' })
      const helpRow = within(anywhere).getByText('Open this help and reference').closest('li')
      expect(helpRow?.querySelector('kbd')?.textContent).toContain('?')
      expect(panel.querySelector('[data-combo="Alt+1"]')).not.toBeNull()
    })
  })

  describe('glossary', () => {
    it('filters terms as you type and says when nothing matches', () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp('glossary'))

      const panel = screen.getByRole('tabpanel', { name: 'Glossary' })
      const terms = () => within(panel).queryAllByRole('term').map((el) => el.textContent)
      expect(terms()).toHaveLength(GLOSSARY.length)

      const filter = within(panel).getByRole('searchbox', { name: 'Filter terms' })
      fireEvent.change(filter, { target: { value: 'divergence' } })
      expect(terms()).toContain('Point of divergence')
      expect(terms()).not.toContain('Arc')
      expect(within(panel).getByRole('status')).toHaveTextContent(`of ${GLOSSARY.length} terms`)

      // Aliases match too.
      fireEvent.change(filter, { target: { value: 'pod' } })
      expect(terms()).toEqual(['Point of divergence'])

      fireEvent.change(filter, { target: { value: 'zzz-no-such-term' } })
      expect(terms()).toHaveLength(0)
      expect(within(panel).getByText(/No terms match/)).toBeInTheDocument()
    })

    it('has one entry for each term', () => {
      for (const key of ['id', 'term'] as const) {
        const all = GLOSSARY.map((entry) => entry[key])
        expect(all.filter((each, at) => all.indexOf(each) !== at)).toEqual([])
      }
    })

    it('covers the core domain vocabulary', () => {
      const terms = GLOSSARY.map((entry) => entry.term)
      for (const term of [
        'Graph', 'Event', 'Arc', 'Causal link', 'Direct link', 'Indirect link', 'Contributory link',
        'Weight', 'Confidence', 'Causal-order invariant', 'Inferred pressure', 'Point of divergence',
        'Branch', 'Version', 'Merge', 'Actor and target',
        // #184
        'World calendar', 'Live sync', 'Counterfactual', 'Simulate forward', 'Bring in history',
        'Firm, probable and speculative',
        // #187: the in-app reference names the remaining tools and settings.
        'Explore Paths', 'Suggest Links', 'Thematic layout', 'Settings',
      ]) {
        expect(terms).toContain(term)
      }
      for (const word of ['extract', 'review', 'probable', 'speculative']) expect(filterGlossary(word)).not.toHaveLength(0)
      expect(filterGlossary('environmental').map((entry) => entry.id)).toContain('inferred-pressure')
    })
  })

  describe('accessibility', () => {
    it('has no axe violations on any tab', async () => {
      renderWithProviders(<HelpHarness />)
      act(() => useHelpStore.getState().openHelp())
      expect(await axe(getHelpDialog())).toHaveNoViolations()

      fireEvent.click(screen.getByRole('tab', { name: 'Mouse' }))
      expect(await axe(getHelpDialog())).toHaveNoViolations()

      fireEvent.click(screen.getByRole('tab', { name: 'Glossary' }))
      expect(await axe(getHelpDialog())).toHaveNoViolations()
    })
  })
})

describe('shortcut registry', () => {
  it('has unique ids and only known scopes', () => {
    const ids = SHORTCUTS.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    const scopes = new Set(SHORTCUT_SCOPES.map((s) => s.id))
    for (const shortcut of SHORTCUTS) {
      expect(scopes.has(shortcut.scope)).toBe(true)
      expect(shortcut.combos.length).toBeGreaterThan(0)
    }
  })

  it('lists every view switch the layout handles: Shift+n, with Alt+n as an alternative', () => {
    for (const config of VIEW_SHORTCUT_CONFIGS) {
      const entry = SHORTCUTS.find((s) => s.id === `view-${config.mode}`)
      expect(entry?.combos.map(formatCombo)).toEqual([`Shift+${config.shortcut}`, `Alt+${config.shortcut}`])
    }
  })

  it('lists every causal-graph layout and action key, with a name for each layout', () => {
    for (const [key, layout] of Object.entries(LAYOUT_SHORTCUTS)) {
      expect(LAYOUT_LABELS[layout]).toBeDefined()
      const entry = SHORTCUTS.find((s) => s.id === `layout-${layout}`)
      expect(entry?.combos.map(formatCombo)).toEqual([key])
    }
    for (const key of Object.keys(ACTION_SHORTCUTS)) {
      expect(
        SHORTCUTS.some((s) => s.scope === 'causal' && s.combos.some((c) => formatCombo(c) === key.toUpperCase()))
      ).toBe(true)
    }
  })

  it('isTypingTarget recognises fields and editable regions only', () => {
    const input = document.createElement('input')
    const select = document.createElement('select')
    const button = document.createElement('button')
    expect(isTypingTarget(input)).toBe(true)
    expect(isTypingTarget(select)).toBe(true)
    expect(isTypingTarget(button)).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
    expect(isTypingTarget(document)).toBe(false)
  })
})
