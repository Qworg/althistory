import { useFeedbackStore } from '@/components/feedback/feedbackStore'

/**
 * What a view's fallback says. Feedback is offered only where the button is
 * there to use: a build without it, or a server that has it off, gets none.
 */
export function ViewCrashNote() {
  const feedback = useFeedbackStore((state) => state.available)
  return (
    <p className="mt-1 text-sm text-ink-secondary">
      An unexpected error stopped it from rendering. The rest of the app still works: open another view or
      graph from the navigation{feedback ? ', or report this with Feedback' : ''}.
    </p>
  )
}
