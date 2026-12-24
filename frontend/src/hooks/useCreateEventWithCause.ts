import { useCallback } from 'react'
import { useCreateCausalLink, useCreateEvent } from './useAPI'
import type { CausalRelationship, CreateEventRequest, Event } from '@/types'
import type { CausalLinkType, EventSaveExtras } from '@/components/modals/EventDetailModal'
import { useGlobalStore } from '@/stores/globalStore'
import { useGraphEditHistory } from './useGraphEditHistory'

/** A new link's weight by its kind, until the user tunes it in the causal graph. */
const DEFAULT_LINK_WEIGHT: Record<CausalLinkType, number> = {
  direct: 0.7,
  indirect: 0.4,
  contributory: 0.5,
}

export type CreateEventOutcome =
  /** Created, and linked to its cause when one was named. */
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

/**
 * Creates an event from the event form, then the link to the cause the form
 * named. The link needs the new event's id, so it follows the create; an
 * offline create is queued, and the link with it cannot be (the caller says so).
 * Either way the graph's edit history knows: one Undo takes back both.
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
      let link: CausalRelationship | undefined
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
      } finally {
        // The event is there whether or not its link could be made.
        recorded.eventCreated(event, link)
      }
      return { status: 'created', event, linked: true }
    },
    [createEvent, createLink, recordedIn]
  )
}
