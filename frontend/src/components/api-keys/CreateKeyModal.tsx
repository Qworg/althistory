/**
 * CreateKeyModal -- the create view of the API key dashboard.
 *
 * The unit owns the form body only: the modal chrome (title, footer buttons
 * and dismissal) belongs to the composition root, so the dashboard keeps
 * rendering exactly one dialog and the focus trap / ARIA wiring of the
 * shared ModalBase is untouched. The fields are KeyForm's, shared with the
 * edit view.
 */

import React from 'react'
import type { CreateApiKeyRequest } from '@/types'
import { KeyForm, type KeyFormGraph } from './KeyForm'

export interface CreateKeyModalProps {
  /**
   * Called with the create request when the form is submitted.
   *
   * There is no `isOpen`: the form is mounted only while the create view is
   * showing, so the prop could only ever be `true`. Keeping it would suggest
   * the component could be mounted and hidden, and then its form state would
   * survive a Cancel that currently resets it.
   */
  readonly onCreate: (request: CreateApiKeyRequest) => void
  /** Whether a create request is in flight. */
  readonly isLoading: boolean
  /** The graphs the key can be limited to. */
  readonly graphs?: readonly KeyFormGraph[]
}

const NO_GRAPHS: readonly KeyFormGraph[] = []

export const CreateKeyModal: React.FC<CreateKeyModalProps> = ({ onCreate, isLoading, graphs = NO_GRAPHS }) => (
  <KeyForm mode="create" onSubmit={onCreate} isLoading={isLoading} graphs={graphs} />
)

export default CreateKeyModal
