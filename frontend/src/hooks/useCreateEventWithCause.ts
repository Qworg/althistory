import { useCallback } from 'react'
import { useCreateCausalLink, useCreateEvent } from './useAPI'
import type { CausalRelationship, CreateEventRequest, Event } from '@/types'
import type { CausalLinkType, EventSaveExtras } from '@/components/modals/EventDetailModal'
import { useGlobalStore } from '@/stores/globalStore'
import { useGraphEditHistory } from './useGraphEditHistory'
import { describeWriteFailure, failureKind } from '@/services/failureText'
import { refusalMessage } from '@/services/keyRefusals'

/** A new link's weight by its kind, until the user tunes it in the causal graph. */
const DEFAULT_LINK_WEIGHT: Record<CausalLinkType, number> = {
  direct: 0.7,
  indirect: 0.4,
  contributory: 0.5,
}

export type CreateEventOutcome =
  /** Created, and linked to its cause when one was named and the link was made. */
  | { status: 'created'; event: Event; linked: boolean }
  /** Offline: the create is queued and its cause link could not be made yet. */
  | { status: 'queued'; linkSkipped: boolean }

/**
 * What is said when, offline, the event is queued and the link is not made.
 * The hook says it itself, so every door that creates an event says it (the
 * toolbar's New event used to drop the link without a word).
 */
export const SKIPPED_CAUSE_LINK_NOTICE =
  'You are offline: the event is queued, but its cause link was not made. Link it once you are back online.'

/** What is said when the event is saved and the link to its cause is not. */
export function linkFailedNotice(description: string, error: unknown): string {
  // Without an answer nobody knows whether the link was made.
  const made = failureKind(error) === 'unanswered' ? 'may not have been made' : 'was not made'
  const why = describeWriteFailure(error) || 'Too many requests were sent in a short time.'
  // For a refused key, trying the same in the causal graph cannot help.
  const next = refusalMessage(error) ? '' : ' You can link them in the Causal Graph.'
  return `The event “${description}” was saved, but the link to its cause ${made}. ${why}${next}`
}

/**
 * Creates an event from the event form, then the link to the cause the form
 * named. The link needs the new event's id, so it follows the create; an
 * offline create is queued, and the link with it cannot be. Either way the
 * graph's edit history knows: one Undo takes back both.
 *
 * It fails only when the event was not made. Once the event exists, a link that
 * fails, for whatever reason, is told in a notice of its own: the form that
 * asked would otherwise say that nothing was saved, and saving again would make
 * the event twice.
 */
export function useCreateEventWithCause() {
  const createEvent = useCreateEvent()
  const createLink = useCreateCausalLink()
  const { recordedIn } = useGraphEditHistory()

  return useCallback(
    async (
      data: CreateEventRequest,
      extras?: EventSaveExtras,
      /** The graph the form was opened on: both writes go there. */
      graphId?: string | null
    ): Promise<CreateEventOutcome> => {
      // A link says why. Checked before the event is made, so a cause without
      // evidence does not leave an event whose link was then refused.
      if (extras?.cause && !extras.cause.evidence.trim()) {
        throw new Error('Evidence is required: say why that event caused this one.')
      }
      const recorded = recordedIn(graphId)
      const outcome = await createEvent.mutateAsync({ ...data, ...(graphId ? { graphId } : {}) })
      if (outcome.delivery === 'queued') {
        const linkSkipped = Boolean(extras?.cause)
        recorded.queued(`create "${data.description}"`)
        if (linkSkipped) useGlobalStore.getState().addError({ type: 'info', message: SKIPPED_CAUSE_LINK_NOTICE })
        return { status: 'queued', linkSkipped }
      }
      const event = outcome.value
      const cause = extras?.cause
      if (!cause) {
        recorded.eventCreated(event)
        return { status: 'created', event, linked: false }
      }
      const confidence = typeof data.metadata?.confidence === 'number' ? data.metadata.confidence : 0.7
      let link: CausalRelationship
      try {
        link = await createLink.mutateAsync({
          causeId: cause.eventId,
          effectId: event.id,
          relationship: {
            relationship_type: cause.type,
            weight: DEFAULT_LINK_WEIGHT[cause.type],
            confidence,
            evidence: cause.evidence.trim(),
          },
          ...(graphId ? { graphId } : {}),
        })
      } catch (error) {
        console.error('Failed to link the new event to its cause:', error)
        useGlobalStore.getState().addError({ type: 'request', message: linkFailedNotice(data.description, error) })
        // The event is there without its link.
        recorded.eventCreated(event)
        return { status: 'created', event, linked: false }
      }
      recorded.eventCreated(event, link)
      return { status: 'created', event, linked: true }
    },
    [createEvent, createLink, recordedIn]
  )
}
