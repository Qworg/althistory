import { useId } from 'react'
import { useReadOnlyKey } from '@/hooks/useKeyAccess'

interface Gesture {
  does: string
  how: string
  /** Not for a key that only reads. */
  writes?: boolean
  /** Only for a key that only reads: what is left of a gesture that otherwise writes. */
  readsOnly?: boolean
}

const GROUPS: ReadonlyArray<{ title: string; gestures: readonly Gesture[] }> = [
  {
    title: 'Timeline, with a mouse',
    gestures: [
      { does: 'See an event or an arc, and trace what an event caused', how: 'Click it' },
      { does: 'Edit, delete, branch from it, and more', how: 'Right-click it', writes: true },
      { does: 'Open its menu', how: 'Right-click it', readsOnly: true },
      { does: 'Add an event', how: 'Double-click an empty place', writes: true },
      { does: 'Move an event to another date', how: 'Drag it', writes: true },
      { does: 'Make an arc', how: 'Shift+drag across a stretch', writes: true },
      { does: 'Change where an arc starts or ends', how: 'Drag its edge', writes: true },
      { does: 'Zoom and pan', how: 'Scroll, and drag an empty place' },
    ],
  },
  {
    title: 'Timeline, on a touch screen',
    gestures: [
      { does: 'See an event or an arc', how: 'Tap it' },
      { does: 'Edit, delete, branch from it, and more', how: 'Hold it, then lift', writes: true },
      { does: 'Open its menu', how: 'Hold it, then lift', readsOnly: true },
      { does: 'Move an event, or an arc’s edge', how: 'Hold it, then drag', writes: true },
      { does: 'Zoom', how: 'Two fingers' },
    ],
  },
  {
    title: 'Causal graph',
    gestures: [
      { does: 'See an event and its links', how: 'Click or tap it' },
      { does: 'Edit an event or a link', how: 'Right-click it', writes: true },
      { does: 'See how strong a link is', how: 'Rest the pointer on it' },
    ],
  },
]

/** What a mouse or a finger does in each view: the keys are in the tab beside it. */
export function PointerPanel() {
  const readOnly = useReadOnlyKey()
  const prefix = useId()
  return (
    <div className="space-y-5">
      {GROUPS.map(({ title, gestures }, index) => (
        <section key={title} aria-labelledby={`${prefix}-${index}`}>
          <h3 id={`${prefix}-${index}`} className="text-base font-semibold text-ink">
            {title}
          </h3>
          <ul className="mt-1 divide-y divide-line">
            {gestures
              .filter(({ writes, readsOnly }) => (readOnly ? !writes : !readsOnly))
              .map(({ does, how }) => (
                <li key={does} className="flex items-start justify-between gap-4 py-1.5 text-sm">
                  <span className="min-w-0 text-ink">{does}</span>
                  <span className="max-w-[45%] shrink-0 text-right text-ink-secondary">{how}</span>
                </li>
              ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
