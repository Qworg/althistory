import { useBrowserKeyStore } from '@/stores/browserKeyStore'
import { useReadOnlyKey } from '@/hooks/useKeyAccess'

/**
 * Says, beside the tools, that this browser's key can only read, or that the
 * server has refused it; pressing it opens the key's own dialog. Nothing is
 * shown for a key that works and can write.
 */
export function KeyStatusBadge({ className = '' }: { className?: string }) {
  const refused = useBrowserKeyStore((state) => state.refused)
  const openDialog = useBrowserKeyStore((state) => state.setDialogOpen)
  const readOnly = useReadOnlyKey()
  if (!refused && !readOnly) return null
  return (
    <button
      type="button"
      onClick={() => openDialog(true)}
      title={
        refused
          ? 'The server no longer accepts this browser’s key. Nothing is loaded or saved until you use another.'
          : 'This browser’s key can read the history but not change it. See what it may do, or use another key.'
      }
      className={`inline-flex min-h-7 shrink-0 items-center rounded-full border px-2.5 text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-selected ${
        refused ? 'border-danger/40 bg-danger/10 text-danger' : 'border-line bg-subtle text-ink-secondary hover:text-ink'
      } ${className}`}
    >
      {refused ? 'Key refused' : 'Read-only key'}
    </button>
  )
}
