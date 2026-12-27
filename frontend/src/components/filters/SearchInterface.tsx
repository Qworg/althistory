import { useState, useEffect, useId, useMemo, useRef } from 'react'
import { NotSearched } from '../ui/NotSearched'
import type { Unanswered } from '@/hooks/useTimelineEvents'
import { useDebounce } from '@/hooks/useDebounce'

export interface SearchSuggestion {
  id: string
  text: string
  type: 'event' | 'arc' | 'actor' | 'target'
  description?: string
  /** An event's date, as shown. */
  date?: string
}

/** The events a search finds: the first of them, oldest first, and how many there are. */
export interface FoundEvents {
  /** The text they are the answer to. */
  query: string
  events: SearchSuggestion[]
  total: number
  /** Set when the server did not answer: these are only the matches among the events loaded. */
  notSearched?: { why: NonNullable<Unanswered>; error: unknown; retry: () => void }
}

/** The most arcs, actors and targets suggested under the events found. */
const OTHERS_BESIDE_EVENTS = 5

interface SearchInterfaceProps {
  value: string
  onChange: (value: string) => void
  onSuggestionSelect?: (suggestion: SearchSuggestion) => void
  suggestions?: SearchSuggestion[]
  /** The events the text finds, listed first, as they come (the caller searched); null while there is no answer. */
  found?: FoundEvents | null
  /** Go to an event picked from the list. The text searched for then stays as it is. */
  onEventOpen?: (suggestion: SearchSuggestion) => void
  placeholder?: string
  className?: string
  showSuggestions?: boolean
  isLoading?: boolean
}

/** Stroke icons for suggestion types, in the app's 24×24 outline set. */
function SuggestionTypeIcon({ type }: { type: SearchSuggestion['type'] }) {
  const common = {
    className: 'h-4 w-4',
    fill: 'none',
    viewBox: '0 0 24 24',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  }
  switch (type) {
    case 'event':
      return (
        <svg {...common}>
          <path d="M8 3v4m8-4v4M3 10h18M5 5h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2z" />
        </svg>
      )
    case 'arc':
      return (
        <svg {...common}>
          <path d="M4 7v10M20 7v10M4 12h16" />
        </svg>
      )
    case 'actor':
      return (
        <svg {...common}>
          <path d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
        </svg>
      )
    case 'target':
    default:
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      )
  }
}

export function SearchInterface({
  value,
  onChange,
  onSuggestionSelect,
  suggestions = [],
  found,
  onEventOpen,
  placeholder = 'Search...',
  className = '',
  showSuggestions = true,
  isLoading = false
}: SearchInterfaceProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const [matching, setMatching] = useState<SearchSuggestion[]>([])
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const debouncedValue = useDebounce(value, 300)
  const foundNow = found && debouncedValue.trim() !== '' && found.query === debouncedValue.trim() ? found : null
  const filteredSuggestions = useMemo(
    () => (foundNow && foundNow.events.length > 0 ? [...foundNow.events, ...matching.slice(0, OTHERS_BESIDE_EVENTS)] : matching),
    [foundNow, matching]
  )
  const matches = foundNow && foundNow.total > 0 ? `${foundNow.total.toLocaleString()} ${foundNow.total === 1 ? 'match' : 'matches'}` : null
  const notSearched = foundNow?.notSearched
  const popoverRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const listShown = isOpen && showSuggestions && filteredSuggestions.length > 0
  const popoverShown = listShown || (isOpen && showSuggestions && notSearched !== undefined)
  // Focus stays in the field: the option the arrow keys are on is named by
  // aria-activedescendant, so it is read as they move.
  const optionId = (index: number) => `${listId}-option-${index}`
  const activeOption = listShown && highlightedIndex >= 0 ? optionId(highlightedIndex) : undefined
  useEffect(() => {
    if (activeOption) document.getElementById(activeOption)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeOption])

  // Filter suggestions based on search value
  useEffect(() => {
    if (!debouncedValue.trim()) {
      setMatching([])
      return
    }

    const filtered = suggestions.filter(suggestion =>
      suggestion.text.toLowerCase().includes(debouncedValue.toLowerCase()) ||
      suggestion.description?.toLowerCase().includes(debouncedValue.toLowerCase())
    )
    
    setMatching(filtered.slice(0, 10)) // Limit to 10 suggestions
  }, [debouncedValue, suggestions])

  // Reset highlighted index when suggestions change
  useEffect(() => {
    setHighlightedIndex(-1)
  }, [filteredSuggestions])

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newValue = e.target.value
    onChange(newValue)
    setIsOpen(true)
  }

  const handleInputFocus = () => {
    if (filteredSuggestions.length > 0 || (debouncedValue && filteredSuggestions.length === 0)) {
      setIsOpen(true)
    }
  }

  const handleInputBlur = () => {
    // Delay closing to allow for suggestion clicks
    // (or for a move to the button in the list, which stays while it has focus).
    setTimeout(() => {
      const at = document.activeElement
      if (at !== inputRef.current && !popoverRef.current?.contains(at)) setIsOpen(false)
    }, 150)
  }

  const handleSuggestionClick = (suggestion: SearchSuggestion) => {
    // Back in the field first: that opens the list, which is done with.
    inputRef.current?.focus()
    setIsOpen(false)
    if (suggestion.type === 'event' && onEventOpen) {
      onEventOpen(suggestion)
      return
    }
    onChange(suggestion.text)
    onSuggestionSelect?.(suggestion)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isOpen || filteredSuggestions.length === 0) return

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        setHighlightedIndex(prev => 
          prev < filteredSuggestions.length - 1 ? prev + 1 : 0
        )
        break
      case 'ArrowUp':
        e.preventDefault()
        setHighlightedIndex(prev => 
          prev > 0 ? prev - 1 : filteredSuggestions.length - 1
        )
        break
      case 'Enter':
        e.preventDefault()
        if (highlightedIndex >= 0 && filteredSuggestions[highlightedIndex]) {
          handleSuggestionClick(filteredSuggestions[highlightedIndex])
        }
        break
      case 'Escape':
        setIsOpen(false)
        setHighlightedIndex(-1)
        break
    }
  }

  const clearSearch = () => {
    onChange('')
    setIsOpen(false)
    inputRef.current?.focus()
  }

  const getTypeLabel = (type: SearchSuggestion['type']) => {
    switch (type) {
      case 'event':
        return 'Event'
      case 'arc':
        return 'Arc'
      case 'actor':
        return 'Actor'
      case 'target':
        return 'Target'
      default:
        return 'Item'
    }
  }

  const highlightMatch = (text: string, query: string) => {
    if (!query.trim()) return text

    const regex = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')
    const parts = text.split(regex)

    return parts.map((part, index) => 
      regex.test(part) ? (
        <mark key={index} className="bg-yellow-200 text-yellow-900 px-0.5 rounded">
          {part}
        </mark>
      ) : (
        part
      )
    )
  }

  return (
    <div className={`relative ${className}`}>
      <div className="relative">
        <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
          <svg
            className="h-5 w-5 text-ink-muted"
            aria-hidden="true"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
            />
          </svg>
        </div>
        
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={handleInputChange}
          onFocus={handleInputFocus}
          onBlur={handleInputBlur}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className="w-full pl-10 pr-10 py-2 border border-line rounded-md bg-card text-ink shadow-sm focus:outline-none focus:ring-2 focus:ring-selected focus:border-selected"
          aria-label="Search"
          aria-expanded={listShown}
          aria-controls={listShown ? listId : undefined}
          aria-activedescendant={activeOption}
          aria-haspopup="listbox"
          aria-autocomplete="list"
          role="combobox"
        />
        
        {value && (
          <button
            type="button"
            onClick={clearSearch}
            className="absolute inset-y-0 right-0 pr-3 flex items-center"
            aria-label="Clear search"
          >
            <svg
              className="h-5 w-5 text-ink-muted hover:text-ink"
              aria-hidden="true"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        )}
        
        {isLoading && (
          <div className="absolute inset-y-0 right-0 pr-3 flex items-center">
            <svg
              className="animate-spin h-5 w-5 text-ink-muted"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
              />
            </svg>
          </div>
        )}
      </div>

      {/* Suggestions dropdown */}
      {popoverShown && (
        <div
          ref={popoverRef}
          onBlur={handleInputBlur}
          data-overlay-open
          // What scrolls is a Tab stop of its own in Chromium: Tab goes past it.
          tabIndex={-1}
          className="absolute z-50 w-full mt-1 bg-card border border-line rounded-md shadow-lg max-h-72 overflow-auto"
        >
          {notSearched && (
            <NotSearched
              why={notSearched.why}
              noMatches={foundNow?.total === 0}
              error={notSearched.error}
              onRetry={() => {
                inputRef.current?.focus()
                notSearched.retry()
              }}
              className="border-b border-line px-4 py-2 text-xs"
            />
          )}
          {matches && foundNow && (
            <p className="border-b border-line px-4 py-1.5 text-xs text-ink-secondary" aria-hidden="true" data-testid="search-matches">
              <span className="font-medium text-ink">{matches}</span>
              {foundNow.total > foundNow.events.length && `, the first ${foundNow.events.length} by date`}
            </p>
          )}
          {listShown && <ul
            ref={listRef}
            id={listId}
            role="listbox"
            // What scrolls is a Tab stop of its own in Chromium: Tab goes past
            // the list. And a press leaves the field its focus.
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            aria-label={matches ? `Search suggestions, ${matches}` : 'Search suggestions'}
            className="max-h-60 overflow-auto py-1"
          >
            {filteredSuggestions.map((suggestion, index) => (
              <li
                key={suggestion.id}
                id={optionId(index)}
                role="option"
                aria-selected={index === highlightedIndex}
                className={`px-4 py-2 cursor-pointer flex items-start space-x-3 ${
                  index === highlightedIndex
                    ? 'bg-blue-100 text-blue-900'
                    : 'text-ink hover:bg-subtle'
                }`}
                onClick={() => handleSuggestionClick(suggestion)}
              >
                <span className="flex-shrink-0 mt-0.5 text-ink-muted" aria-hidden="true">
                  <SuggestionTypeIcon type={suggestion.type} />
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium">
                    {highlightMatch(suggestion.text, debouncedValue)}
                  </div>
                  {suggestion.date && (
                    <div className="font-mono-code text-xs text-ink-secondary mt-0.5">{suggestion.date}</div>
                  )}
                  {suggestion.description && (
                    <div className="text-xs text-ink-muted mt-0.5 truncate">
                      {highlightMatch(suggestion.description, debouncedValue)}
                    </div>
                  )}
                </div>
                <span className="text-xs text-ink-muted flex-shrink-0">
                  {getTypeLabel(suggestion.type)}
                </span>
              </li>
            ))}
          </ul>}
        </div>
      )}

      {/* No "No results" popover: it covered the panel below it, and the
          view's own empty state already says so (with a way out). */}
    </div>
  )
}