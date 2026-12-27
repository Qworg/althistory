import { useGlobalStore } from '@/stores/globalStore'

/**
 * The one rule for when an app keyboard shortcut must stand aside.
 *
 * Every document-level shortcut handler (toolbar, view switching, causal graph
 * tools and layouts, undo/redo, help) calls this first, so they all agree on
 * when keys belong to something else:
 *
 * - the user is typing: an input, textarea, select or contenteditable has the
 *   key (the event target, or the focused element for handlers that look);
 * - an IME composition is in progress (the keystroke is building a character);
 * - a modal dialog is open: keys belong to the dialog, so a bare `E` pressed
 *   on its Save button does not open another form behind it, and Escape closes
 *   the dialog without also clearing the selection underneath;
 * - the person switched single-key shortcuts off (Settings) and the key is a
 *   character on its own or with Shift: someone who dictates, or whose hand
 *   shakes, sends such keys without meaning a command (WCAG 2.1.4). Escape,
 *   the arrows, Space, Alt+1-3 and Ctrl/Cmd+Z stay, and so do the keys of a
 *   canvas, which work only while it has the focus.
 */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true
  }
  if (target instanceof HTMLElement && target.isContentEditable) return true
  // jsdom does not implement isContentEditable, and an editable ancestor makes
  // its descendants editable too.
  return target.closest('[contenteditable]:not([contenteditable="false"])') !== null
}

export function isModalOpen(): boolean {
  return document.querySelector('[aria-modal="true"]') !== null
}

/** A letter, digit or sign, alone or with Shift. */
function isSingleCharacterKey(event: KeyboardEvent): boolean {
  return event.key?.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey
}

// Read when the key is pressed. A preference saved before the setting existed has none: on.
const singleKeyShortcutsOn = () => useGlobalStore.getState?.()?.userPreferences?.accessibility?.singleKeyShortcuts !== false

export function shouldIgnoreAppShortcut(event: KeyboardEvent): boolean {
  if (event.isComposing) return true
  if (isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return true
  if (isSingleCharacterKey(event) && !singleKeyShortcutsOn()) return true
  return isModalOpen()
}
