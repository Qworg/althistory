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
}: {
  eventId: string
  graphId: string | null
  onRead?: (event: Event) => void
  onDeleted: () => void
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
  useEffect(() => {
    if (gone) onDeleted()
  }, [gone, onDeleted])
  return null
}
