import { Suspense, useState } from 'react'
import type { BranchComparisonModalProps } from './BranchComparisonModal'
import { lazyWithRetry } from '@/utils/lazyWithRetry'
import { ChunkLoadBoundary } from '@/components/notifications/ChunkLoadBoundary'

// The comparison draws both graphs with Cytoscape, so the dialog is its own
// chunk, with Cytoscape, fetched the first time it opens (#103).
const LoadedBranchComparisonModal = lazyWithRetry(() => import('./BranchComparisonModal'), (m) => m.BranchComparisonModal)

/**
 * The Compare branches dialog, loaded on first open. Once opened it stays
 * mounted, as the dialog did before it was split out, so closing and
 * reopening keeps what was chosen in it.
 */
export function BranchComparisonModal(props: BranchComparisonModalProps) {
  const [opened, setOpened] = useState(props.isOpen)
  if (props.isOpen && !opened) setOpened(true)
  if (!opened) return null
  return (
    <ChunkLoadBoundary what="the branch comparison" placement="floating" onClose={props.onClose} open={props.isOpen}>
      <Suspense fallback={null}>
        <LoadedBranchComparisonModal {...props} />
      </Suspense>
    </ChunkLoadBoundary>
  )
}

export type { BranchComparisonModalProps }
