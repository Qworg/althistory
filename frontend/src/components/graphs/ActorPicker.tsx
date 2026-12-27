/**
 * Picks any number of the graph's actors: a search field over a list of them
 * (WAI-ARIA combobox with a listbox), and the ones picked beside it, each with
 * a button that takes it out. The arrow keys move through the list, Enter picks
 * (or takes out) the highlighted actor or the only match and closes the list,
 * Escape closes it.
 */

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { CheckIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { announce } from '@/components/a11y/announcer'
import { countNoun, FIELD } from '@/components/branch/branchUi'
import { ACTOR_SUMMARY_LIMIT, useActorSearch, useActorSummary } from '@/hooks/useActorEvents'
import { useDebounce } from '@/hooks/useDebounce'

interface ActorPickerProps {
  picked: readonly string[]
  onChange: (picked: string[]) => void
}

export function ActorPicker({ picked, onChange }: ActorPickerProps) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const field = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const id = useId()
  const optionId = (index: number) => `${id}-option-${index}`

  const summary = useActorSummary(true)
  const wanted = text.trim().toLowerCase()
  // A graph with more actors than are listed is searched by the server.
  const more = (summary.data?.total ?? 0) > ACTOR_SUMMARY_LIMIT
  const asked = useDebounce(wanted, 250)
  const search = useActorSearch(more, asked)
  const found = more && wanted !== '' ? search.data : summary.data
  const actors = useMemo(
    () =>
      (found?.actors ?? [])
        // The summary also has those only acted on, whom no event is by.
        .filter(({ name, asActor }) => asActor > 0 && name.toLowerCase().includes(wanted)),
    [found, wanted]
  )
  const searching = summary.isLoading || (more && wanted !== '' && (asked !== wanted || search.isLoading))

  useEffect(() => {
    if (active >= 0) list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  const close = () => {
    setOpen(false)
    setActive(-1)
  }
  // Said: the field keeps the focus, and is empty again.
  const pick = (name: string) => {
    onChange([...picked, name])
    announce(`Picked ${name}`)
  }
  const drop = (name: string) => {
    onChange(picked.filter((other) => other !== name))
    announce(`Removed ${name}`)
  }
  const toggle = (name: string) => {
    if (picked.includes(name)) drop(name)
    else pick(name)
    setText('')
    // It covers what is under the field; typing, an arrow or a click opens it again.
    close()
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setOpen(true)
      if (actors.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((index) => (index < 0 && step < 0 ? actors.length - 1 : (index + step + actors.length) % actors.length))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const only = wanted !== '' && actors.length === 1 ? actors[0] : undefined
      const name = (open ? (actors[active] ?? only)?.name : undefined) ?? (summary.isError ? text.trim() : '')
      if (name !== '') toggle(name)
    } else if (event.key === 'Escape' && open) {
      // Only the list: the drawer it is in closes with the next one.
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  return (
    <div>
      <label htmlFor={`${id}-field`} className="text-xs text-ink-muted">
        Actors
      </label>
      {picked.length > 0 && (
        <ul aria-label="Picked actors" className="my-1 flex flex-wrap gap-1">
          {picked.map((name) => (
            <li
              key={name}
              className="flex max-w-full items-center gap-1 rounded border border-line bg-subtle pl-2 text-sm text-ink"
            >
              <span className="truncate">{name}</span>
              <button
                type="button"
                onClick={() => {
                  drop(name)
                  field.current?.focus()
                }}
                aria-label={`Remove ${name}`}
                className="rounded p-1.5 text-ink-muted hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
              >
                <XMarkIcon className="h-4 w-4" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="relative">
        <input
          ref={field}
          id={`${id}-field`}
          type="text"
          role="combobox"
          // Marks it as a popup of its own, so Escape closes the list before the dialog (useStackedDialogKeys).
          aria-haspopup="listbox"
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? `${id}-list` : undefined}
          aria-activedescendant={open && active >= 0 && active < actors.length ? optionId(active) : undefined}
          aria-describedby={summary.isError ? `${id}-unread` : undefined}
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            setActive(-1)
            setOpen(true)
          }}
          onClick={() => setOpen(true)}
          onBlur={() => {
            // A whole name typed and left is picked, as it reads; anything else picks nobody.
            const whole = actors.find(({ name }) => name.toLowerCase() === wanted)
            if (whole && !picked.includes(whole.name)) pick(whole.name)
            setText('')
            close()
          }}
          onKeyDown={onKeyDown}
          placeholder={picked.length > 0 ? 'Add another actor' : 'Search the graph’s actors'}
          className={`${FIELD} w-full`}
        />
        {open && !summary.isError && (
          <div className="absolute z-10 mt-1 w-full rounded-md border border-line bg-card shadow-lg">
            <ul
              ref={list}
              id={`${id}-list`}
              role="listbox"
              // What scrolls is a Tab stop of its own in Chromium: Tab goes past the list.
              tabIndex={-1}
              // The search field keeps focus; a press must not take it.
              onMouseDown={(event) => event.preventDefault()}
              aria-label="Matching actors"
              aria-multiselectable="true"
              className="max-h-48 overflow-y-auto text-sm"
            >
              {actors.map(({ name, asActor }, index) => (
                <li
                  key={name}
                  id={optionId(index)}
                  role="option"
                  aria-selected={picked.includes(name)}
                  onClick={() => toggle(name)}
                  onMouseMove={() => setActive(index)}
                  className={`flex cursor-pointer items-center gap-2 px-3 py-2 [@media(pointer:coarse)]:py-3 text-ink ${
                    index === active ? 'bg-subtle outline outline-2 -outline-offset-2 outline-selected' : ''
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">{name}</span>
                  <span className="flex-shrink-0 text-xs text-ink-muted">{countNoun(asActor, 'event')}</span>
                  <CheckIcon
                    aria-hidden="true"
                    className={`h-4 w-4 flex-shrink-0 text-baseline ${picked.includes(name) ? '' : 'invisible'}`}
                  />
                </li>
              ))}
            </ul>
            {actors.length === 0 && (
              <p role="status" className="px-3 py-2 text-sm text-ink-muted">
                {searching
                  ? 'Reading the actors…'
                  : search.isError
                    ? 'The actors could not be searched.'
                    : wanted === ''
                      ? 'This graph has no actors yet.'
                      : 'No actor has that in their name.'}
              </p>
            )}
          </div>
        )}
      </div>
      {summary.isError && (
        <p id={`${id}-unread`} className="mt-1 text-xs text-ink-muted">
          The graph’s actors could not be listed. Type a name as the graph has it, and press Enter.
        </p>
      )}
    </div>
  )
}
