import { useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { queryKeys } from '@/hooks/useAPI'
import type { Event } from '@/types'

/**
 * Reads the event an open form edits, and again when the live feed says it
 * changed, and hands each reading to the form. Draws nothing. Only what was
 * read since the form opened counts: a copy cached earlier can be older than
 * the event the form was filled from.
 */
export function EventLiveValues({
  eventId,
  graphId,
  onRead,
  onDeleted,
  onUnread,
}: {
  eventId: string
  graphId: string | null
  onRead?: (event: Event) => void
  onDeleted: () => void
  /** Whether the event as it is now is not known: it could not be read, and what was read before no longer holds. */
  onUnread?: (unread: boolean) => void
}) {
  const { data, error, isFetchedAfterMount } = useQuery({
    queryKey: queryKeys.events.detail(graphId, eventId),
    queryFn: () => apiClient.events.getById(eventId, { graphId }),
    staleTime: 0,
    retry: false,
  })
  const gone = (error as { status?: unknown } | null)?.status === 404

  useEffect(() => {
    if (isFetchedAfterMount && data && data.id === eventId && !gone) onRead?.(data)
  }, [data, eventId, gone, isFetchedAfterMount, onRead])
  const unread = Boolean(error) && !data
  useEffect(() => onUnread?.(unread), [unread, onUnread])
  useEffect(() => {
    if (gone) onDeleted()
  }, [gone, onDeleted])
  return null
}
