import React, { useState, useCallback, useMemo, useId, useRef, useEffect } from 'react'
import { ChevronDownIcon, MagnifyingGlassIcon, XMarkIcon } from '@heroicons/react/24/outline'

export interface ActorSelectorProps {
  actors: string[]
  selectedActor: string
  onActorSelect: (actor: string) => void
  className?: string
  placeholder?: string
}

/**
 * Picks one actor from a searchable list. The trigger opens a search field
 * that is a combobox over a listbox of the actors (WAI-ARIA combobox with
 * listbox popup): the arrow keys move through the options (Home and End
 * stay with the text), Enter picks the highlighted one (or the only match) and Escape closes the
 * list and returns to the trigger. Clear is its own button beside the
 * trigger, not a control nested inside it.
 */
export function ActorSelector({
  actors,
  selectedActor,
  onActorSelect,
  className = '',
  placeholder = 'Search and select an actor...'
}: ActorSelectorProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(-1)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const baseId = useId()
  const labelId = `${baseId}-label`
  const valueId = `${baseId}-value`
  const listId = `${baseId}-list`
  const optionId = (index: number) => `${baseId}-option-${index}`

  // Filter actors based on search query
  const filteredActors = useMemo(() => {
    if (!searchQuery.trim()) return actors

    const query = searchQuery.toLowerCase()
    return actors.filter(actor =>
      actor.toLowerCase().includes(query)
    )
  }, [actors, searchQuery])

  // The highlighted option follows the list as it is filtered.
  useEffect(() => {
    setActiveIndex((index) => (index >= filteredActors.length ? filteredActors.length - 1 : index))
  }, [filteredActors.length])

  // Keep the highlighted option in view.
  useEffect(() => {
    if (activeIndex < 0) return
    const option = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
    option?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  const close = useCallback((refocus: boolean) => {
    setIsOpen(false)
    setSearchQuery('')
    setActiveIndex(-1)
    if (refocus) triggerRef.current?.focus()
  }, [])

  const handleActorSelect = useCallback((actor: string) => {
    onActorSelect(actor)
    close(true)
  }, [onActorSelect, close])

  const handleClearSelection = useCallback(() => {
    onActorSelect('')
    setSearchQuery('')
    triggerRef.current?.focus()
  }, [onActorSelect])

  const handleToggleDropdown = useCallback(() => {
    if (isOpen) {
      close(false)
      return
    }
    setSearchQuery('')
    setActiveIndex(selectedActor ? actors.indexOf(selectedActor) : -1)
    setIsOpen(true)
  }, [isOpen, close, actors, selectedActor])

  const handleSearchChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchQuery(e.target.value)
    // Typing highlights nothing: Enter then picks only a sole match, as
    // before; the arrow keys choose among several.
    setActiveIndex(-1)
  }, [])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const last = filteredActors.length - 1
    switch (e.key) {
      case 'Escape':
        e.preventDefault()
        // Handled here: the page's own Escape (clear the selection) stays out.
        e.stopPropagation()
        close(true)
        return
      case 'ArrowDown':
        e.preventDefault()
        if (last >= 0) setActiveIndex((i) => (i < 0 || i >= last ? 0 : i + 1))
        return
      case 'ArrowUp':
        e.preventDefault()
        if (last >= 0) setActiveIndex((i) => (i <= 0 ? last : i - 1))
        return
      case 'Enter': {
        if (e.nativeEvent.isComposing) return
        e.preventDefault()
        const picked = filteredActors[activeIndex] ?? (filteredActors.length === 1 ? filteredActors[0] : undefined)
        if (picked) handleActorSelect(picked)
        return
      }
      case 'Tab':
        close(false)
        return
    }
  }, [filteredActors, activeIndex, handleActorSelect, close])

  const activeOption = isOpen && activeIndex >= 0 && activeIndex < filteredActors.length ? optionId(activeIndex) : undefined

  return (
    <div className={`relative ${className}`}>
      <span id={labelId} className="block text-sm font-medium text-ink-secondary mb-2">
        Select Actor
      </span>

      {/* Main selector button */}
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          onClick={handleToggleDropdown}
          className={`relative w-full bg-card border border-line rounded-md shadow-sm pl-3 ${selectedActor ? 'pr-16' : 'pr-10'} py-2 text-left cursor-pointer focus:outline-none focus:ring-1 focus:ring-selected focus:border-selected sm:text-sm ${
            isOpen ? 'ring-1 ring-selected border-selected' : ''
          }`}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-controls={isOpen ? listId : undefined}
          aria-labelledby={`${labelId} ${valueId}`}
        >
          <span id={valueId} className="block truncate">
            {selectedActor || placeholder}
          </span>

          {/* Dropdown arrow */}
          <span className="absolute inset-y-0 right-0 flex items-center pr-2 pointer-events-none">
            <ChevronDownIcon
              aria-hidden="true"
              className={`h-5 w-5 text-ink-muted transition-transform duration-200 ${
                isOpen ? 'transform rotate-180' : ''
              }`}
            />
          </span>
        </button>

        {/* Clear button: a sibling of the trigger, laid over its right end. */}
        {selectedActor && (
          <button
            type="button"
            onClick={handleClearSelection}
            className="absolute inset-y-0 right-8 flex items-center px-1 my-1 rounded text-ink-muted hover:text-ink-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
            aria-label="Clear selection"
          >
            <XMarkIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        )}

        {/* Dropdown menu */}
        {isOpen && (
          <div className="absolute z-10 mt-1 w-full bg-card shadow-lg max-h-60 rounded-md py-1 text-base ring-1 ring-black/5 overflow-auto sm:text-sm">
            {/* Search input */}
            <div className="sticky top-0 bg-card px-3 py-2 border-b border-line">
              <div className="relative">
                <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                  <MagnifyingGlassIcon className="h-4 w-4 text-ink-muted" aria-hidden="true" />
                </div>
                <input
                  type="text"
                  role="combobox"
                  aria-label="Search actors"
                  aria-autocomplete="list"
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-activedescendant={activeOption}
                  value={searchQuery}
                  onChange={handleSearchChange}
                  onKeyDown={handleKeyDown}
                  className="block w-full pl-10 pr-3 py-2 border border-line rounded-md leading-5 bg-card text-ink focus:outline-none focus:ring-1 focus:ring-selected focus:border-selected sm:text-sm"
                  placeholder="Search actors..."
                  autoFocus
                />
              </div>
            </div>

            {/* Actor list */}
            <ul
              ref={listRef}
              id={listId}
              role="listbox"
              aria-labelledby={labelId}
              // What scrolls is a Tab stop of its own in Chromium: Tab goes past the list.
              tabIndex={-1}
              className="max-h-48 overflow-y-auto"
            >
              {filteredActors.map((actor, index) => (
                <li
                  key={actor}
                  id={optionId(index)}
                  data-index={index}
                  role="option"
                  aria-selected={actor === selectedActor}
                  // The search field keeps focus; a press must not take it.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleActorSelect(actor)}
                  onMouseMove={() => setActiveIndex(index)}
                  className={`relative w-full cursor-pointer text-left pl-3 pr-10 py-2 ${
                    actor === selectedActor ? 'bg-baseline/10 text-ink font-medium' : 'text-ink'
                  } ${index === activeIndex ? 'outline outline-2 -outline-offset-2 outline-selected bg-subtle' : ''}`}
                >
                  <span className="block truncate">{actor}</span>
                  {actor === selectedActor && (
                    <span className="absolute inset-y-0 right-0 flex items-center pr-4 text-baseline">
                      <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                        <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                      </svg>
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {filteredActors.length === 0 && (
              <div className="px-3 py-2 text-ink-muted text-sm" role="status">
                {searchQuery ? `No actors found matching "${searchQuery}"` : 'No actors available'}
              </div>
            )}

            {/* Actor count */}
            {filteredActors.length > 0 && (
              <div className="sticky bottom-0 bg-subtle px-3 py-2 text-xs text-ink-muted border-t border-line">
                {filteredActors.length} of {actors.length} actors
                {searchQuery && ` matching "${searchQuery}"`}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Click outside to close */}
      {isOpen && (
        <div
          className="fixed inset-0 z-0"
          onClick={() => close(false)}
          aria-hidden="true"
        />
      )}
    </div>
  )
}
