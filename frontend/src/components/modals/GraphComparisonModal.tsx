import React from 'react'
import { BranchComparisonModal, type BranchComparisonModalProps } from '@/components/branch/LazyBranchComparisonModal'

export type GraphComparisonModalProps = BranchComparisonModalProps

/**
 * GraphComparisonModal provides backwards compatibility for existing modal invocations,
 * powered by the Compare branches dialog (BranchComparisonModal).
 */
export const GraphComparisonModal: React.FC<GraphComparisonModalProps> = (props) => {
  return <BranchComparisonModal {...props} />
}