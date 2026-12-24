/**
 * "This browser's key": which key the app sends, what it may do, and changing
 * or forgetting it (#178). It shows what the server says of the key and its
 * first characters, never the key.
 */

import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ModalBase } from '@/components/modals/ModalBase'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { BuiltInKeyOffer } from '@/components/graphs/ApiKeyRequired'
import { useGraphs } from '@/hooks/useGraphs'
import { forgetStoredApiKey } from '@/services/api'
import { currentApiKeyPrefix, currentKeySource, hasBuiltInKey } from '@/services/currentApiKey'
import { waitingForAKey } from '@/offline/queuedChange'
import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { KeyEntryForm } from './KeyEntryForm'
import { PERMISSION_LABELS } from './permissions'
import { keyMoment } from './expiry'
import type { ApiKey } from '@/types'

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid grid-cols-[7rem_minmax(0,1fr)] gap-3 py-1.5">
    <dt className="text-ink-muted">{label}</dt>
    <dd className="min-w-0 break-words text-ink">{children}</dd>
  </div>
)

export function BrowserKeyDialog() {
  const isOpen = useBrowserKeyStore((state) => state.dialogOpen)
  // Mounted only while open, so that it reads the graph list only then.
  return isOpen ? <OpenDialog /> : null
}

function OpenDialog() {
  const { info, refused, setDialogOpen } = useBrowserKeyStore()
  const queryClient = useQueryClient()
  const [forgetting, setForgetting] = useState(false)
  const close = () => setDialogOpen(false)

  const source = currentKeySource()
  const prefix = currentApiKeyPrefix()

  const forget = () => {
    forgetStoredApiKey()
    void queryClient.resetQueries()
    setForgetting(false)
    close()
  }

  return (
    <ModalBase isOpen onClose={close} title="This browser’s key" size="lg">
      <div className="space-y-5 text-sm">
        {refused && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-ink">
            The server no longer accepts this key. It may have been revoked or have expired. What is on screen stays,
            but nothing more is loaded or saved until you use another key.
          </p>
        )}

        {source === null ? (
          <p className="text-ink-secondary">This browser sends no key.</p>
        ) : (
          <dl className="divide-y divide-line">
            {info && <Row label="Name">{info.name}</Row>}
            <Row label="Starts with">
              <span className="font-mono-code">{prefix}…</span>
            </Row>
            <Row label="Comes from">
              {source === 'stored' ? 'Entered in this browser' : 'Built into the app: everyone who opens it uses this key'}
            </Row>
            {info && <Details info={info} />}
            {!info && !refused && <Row label="May do">The server did not say.</Row>}
          </dl>
        )}

        <section aria-labelledby="change-key-heading" className="border-t border-line pt-4">
          <h3 id="change-key-heading" className="mb-2 font-display text-lg font-semibold text-ink">
            {source === null ? 'Add a key' : 'Use another key'}
          </h3>
          <KeyEntryForm keepView={refused} onUsed={close} />
        </section>

        {source === 'stored' && refused && <BuiltInKeyOffer onUsed={close} />}
        {source === 'stored' && !refused && (
          <section className="border-t border-line pt-4">
            <button
              type="button"
              onClick={() => setForgetting(true)}
              className="rounded-md border border-line px-3 py-1.5 font-medium text-danger hover:bg-danger/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
            >
              Forget this key
            </button>
          </section>
        )}
      </div>

      <ConfirmDialog
        isOpen={forgetting}
        variant="warning"
        title="Forget this browser’s key?"
        message={
          (hasBuiltInKey()
            ? 'The app then uses the key built into it, which may be allowed more or less.'
            : 'The app then can’t open your graphs until you enter a key.') +
          ' The key itself goes on working: have it with you if you want to enter it again.' +
          waitingForAKey()
        }
        confirmLabel="Forget key"
        onConfirm={forget}
        onCancel={() => setForgetting(false)}
      />
    </ModalBase>
  )
}

function Details({ info }: { info: ApiKey }) {
  const { data } = useGraphs()
  const graphs = info.allowedGraphs
  const names =
    graphs === '*'
      ? 'All graphs'
      : (Array.isArray(graphs) ? graphs : [graphs])
          .map((id) => data?.graphs.find((graph) => graph.id === id)?.name ?? `${id} (not in the list)`)
          .join(', ')
  return (
    <>
      <Row label="May do">
        {info.permissions.includes('admin')
          ? 'Everything (Admin)'
          : info.permissions.map((permission) => PERMISSION_LABELS[permission] ?? permission).join(', ')}
      </Row>
      <Row label="Graphs">{names}</Row>
      <Row label="Expires">{info.expiresAt ? keyMoment(info.expiresAt) : 'Never'}</Row>
    </>
  )
}
