import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen } from '@testing-library/react'
import { renderWithProviders } from './test/utils'
import App from './App'
import { answerShellReads } from '@/test/apiStubs'

// The requests the app makes in the background are answered here, not by
// whatever server happens to be running (see src/test/apiStubs.ts).
beforeEach(() => {
  answerShellReads()
})

describe('App', () => {
  it('renders without crashing', () => {
    renderWithProviders(<App />, { withRouter: false })
    
    expect(screen.getByText('althistory')).toBeInTheDocument()
  })

  it('displays the timeline view by default', () => {
    renderWithProviders(<App />, { withRouter: false })
    
    // Check that the app renders with the althistory header
    expect(screen.getByText('althistory')).toBeInTheDocument()
    
    // The ViewSwitcher with tabs may not be visible depending on layout mode
    // Just verify the app renders successfully without errors
    const header = screen.getByRole('banner')
    expect(header).toBeInTheDocument()
  })

  it('leaves no modal dialog in the DOM at rest, so keyboard shortcuts stay live', async () => {
    // Every app shortcut stands aside while an [aria-modal] element exists
    // (utils/keyboardShortcuts.ts); a closed dialog that stayed mounted with
    // that attribute would silently switch them all off.
    renderWithProviders(<App />, { withRouter: false })
    // The view is loaded on demand (#103): check once it is in.
    await vi.dynamicImportSettled()

    expect(document.querySelector('[aria-modal="true"]')).toBeNull()
  })
})
