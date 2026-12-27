/**
 * GraphManagerModal Component
 * 
 * Full-featured modal for managing graphs: create, edit, delete, branch, merge.
 */

import { gated, useEmptyGraphAccess, useKeyAccess, useNewGraphAccess } from '@/hooks/useKeyAccess'
import { useState, useCallback, useEffect, useRef, memo } from 'react'
import { 
  useGraphManagement, 
  useGraphBranches,
  useGraphHeadVersion,
} from '@/hooks/useGraphs'
import { Graph, GraphStatus, CreateGraphRequest } from '@/types'
import { ModalBase } from '@/components/modals/ModalBase'
import { BranchComparisonModal } from '@/components/branch/LazyBranchComparisonModal'
import { CreateGraphModal } from './CreateGraphModal'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { useDiscardGuard } from '@/components/modals/useDiscardGuard'
import { reportApiError } from '@/services/rateLimitNotice'
import { OpenMadeBranch } from '@/components/branch/BranchOutcome'
import { branchFailureText, branchToOpen, type BranchMadeBefore } from '@/services/failureText'
import { StillWorking } from '@/components/ui/Waiting'
import { branchLabel, deletedParentText } from './graphTree'
import { DeleteGraphDialog } from './DeleteGraphDialog'
import { DeletedGraphsTab } from './DeletedGraphsTab'
import { quoted } from '@/components/branch/branchUi'
import { WorldCalendarFields } from './WorldCalendarFields'
import { firstPosition } from './firstPosition'
import { useCalendarQuestion } from './useCalendarQuestion'
import { useCalendarDraft, type CalendarDraftState } from './useCalendarDraft'

interface GraphManagerModalProps {
  isOpen: boolean
  onClose: () => void
  initialTab?: Tab
  /** Open on the New Graph form, with this name in it. */
  newGraph?: { name: string } | null
}

/**
 * Graphs and branches. Version history is not a tab here: it is Graph ›
 * Versions, one panel with the restore confirmation and its outcome. A second,
 * simpler copy here restored on a browser confirm() and drifted from it.
 */
type Tab = 'graphs' | 'branches' | 'deleted'

export const GraphManagerModal = memo(function GraphManagerModal({ 
  isOpen, 
  onClose,
  initialTab = 'graphs',
  newGraph = null,
}: GraphManagerModalProps) {
  const [activeTab, setActiveTab] = useState<Tab>(initialTab)
  const [selectedGraph, setSelectedGraph] = useState<Graph | null>(null)
  const [editingGraph, setEditingGraph] = useState<Graph | null>(null)
  const [showCreateModal, setShowCreateModal] = useState(false)
  useEffect(() => {
    if (isOpen && newGraph) setShowCreateModal(true)
  }, [isOpen, newGraph])
  /** The graph as it was when its edit form opened: what a save compares with. */
  const [editedFrom, setEditedFrom] = useState<Graph | null>(null)
  /** What to do once the person agrees to lose an unsaved edit. */
  const [leaveEdit, setLeaveEdit] = useState<(() => void) | null>(null)
  /** The graph the branch dialog was opened on. */
  const [branchSource, setBranchSource] = useState<{ id: string; name: string } | null>(null)
  const [showBranchDialog, setShowBranchDialog] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  /** What a deletion or a restore came to, said over the tabs' contents. */
  const [outcome, setOutcomeState] = useState<{ text: string } | null>(null)
  // A new object each time, so the same words twice are said twice.
  const setOutcome = useCallback((text: string | null) => setOutcomeState(text === null ? null : { text }), [])
  const outcomeRef = useRef<HTMLDivElement>(null)
  // The button that asked goes with its row, now or when the list is read
  // again: focus comes here rather than to the page.
  useEffect(() => {
    if (outcome) outcomeRef.current?.focus()
  }, [outcome])
  /** The graph being switched to, until the server answers. */
  const [switchingTo, setSwitchingTo] = useState<string | null>(null)
  const [switchFailure, setSwitchFailure] = useState<string | null>(null)
  /** Which opening of the manager this is: a switch asked for in an earlier one does not close this one. */
  const openingRef = useRef(0)
  useEffect(() => {
    if (!isOpen) return
    return () => {
      openingRef.current += 1
      setOutcome(null)
      setSwitchFailure(null)
    }
  }, [isOpen, setOutcome])
  const [branchName, setBranchName] = useState('')
  const [branchDescription, setBranchDescription] = useState('')
  const [branchError, setBranchError] = useState<string | null>(null)
  const [madeBefore, setMadeBefore] = useState<BranchMadeBefore | null>(null)
  const [comparingBranchId, setComparingBranchId] = useState<string | null>(null)
  // An edit being saved: the form stays open, with its edits, until the
  // server has it, and a second Save does not send it again.
  const [isSavingEdit, setIsSavingEdit] = useState(false)
  const savingEditRef = useRef(false)
  // The edit form's "World calendar" section, reset to the graph being edited.
  const calendarDraft = useCalendarDraft()
  const resetCalendar = calendarDraft.reset
  const { saveAsked, isChecking: isCheckingDates, dialog: calendarQuestion } = useCalendarQuestion()

  const {
    activeGraphId,
    activeGraph,
    graphs,
    graphsUnavailable = false,
    reloadGraphs,
    isReloadingGraphs = false,
    error: graphsError,
    createGraph,
    updateGraph,
    deleteGraph,
    branchGraph,
    switchGraphAsync,
    isCreating,
    isDeleting,
    isBranching,
  } = useGraphManagement({ quiet: true })
  // Version-history numbers (Graph.version is an internal change counter)
  const headVersion = useGraphHeadVersion(activeGraph?.id, activeGraph?.version)

  const branchesQuery = useGraphBranches(
    activeTab === 'branches' ? activeGraphId : null
  )
  const { data: branches, isLoading: isLoadingBranches } = branchesQuery

  const editDirty =
    editingGraph !== null &&
    editedFrom !== null &&
    (editingGraph.name !== editedFrom.name ||
      (editingGraph.description ?? '') !== (editedFrom.description ?? '') ||
      editingGraph.status !== editedFrom.status ||
      calendarDraft.dirty)
  /** Do `next`, asking first when it would lose an unsaved edit. */
  const leavingEdit = useCallback((next: () => void) => {
    if (editDirty) setLeaveEdit(() => next)
    else next()
  }, [editDirty])

  // Handlers
  const handleSelectGraph = useCallback((graph: Graph) => {
    leavingEdit(() => {
      setSelectedGraph(graph)
      setEditingGraph(null)
    })
  }, [leavingEdit])

  const handleEditGraph = useCallback((graph: Graph) => {
    leavingEdit(() => {
      setEditingGraph(graph)
      setEditedFrom(graph)
      setSelectedGraph(null)
      resetCalendar(graph.calendar ?? null)
    })
  }, [leavingEdit, resetCalendar])

  const handleClose = useCallback(() => {
    leavingEdit(() => {
      setEditingGraph(null)
      onClose()
    })
  }, [leavingEdit, onClose])

  const handleCreateGraph = useCallback(async (request: CreateGraphRequest) => {
    await createGraph(request)
    setShowCreateModal(false)
  }, [createGraph])

  const handleSaveEdit = useCallback(async () => {
    if (!editingGraph || savingEditRef.current) return
    // An invalid calendar keeps the form open with its errors showing.
    const calendar = calendarDraft.resolve()
    if (!calendar.ok) return
    savingEditRef.current = true
    try {
      // Only what was changed: a field left alone may have been changed by
      // someone else since the form opened.
      const from = editedFrom ?? editingGraph
      const data = {
        ...(editingGraph.name !== from.name ? { name: editingGraph.name } : {}),
        ...((editingGraph.description ?? '') !== (from.description ?? '') ? { description: editingGraph.description } : {}),
        ...(editingGraph.status !== from.status ? { status: editingGraph.status } : {}),
        // A calendar to set, null to remove it; left out when unchanged.
        ...(calendar.calendar !== undefined ? { calendar: calendar.calendar } : {}),
      }
      // A calendar that changes how dates read is asked about first. Save is
      // not disabled meanwhile: the question gives the focus back to it.
      const saved = await saveAsked(editingGraph, calendar.calendar, async (choice) => {
        setIsSavingEdit(true)
        if (Object.keys(data).length > 0) await updateGraph({ id: editingGraph.id, data: { ...data, ...choice } })
      })
      if (saved) setEditingGraph(null)
    } catch (error) {
      // The form stays open with the edits in it, to try again.
      reportApiError(`Couldn't save "${editingGraph.name}"`, error)
    } finally {
      savingEditRef.current = false
      setIsSavingEdit(false)
    }
  }, [editingGraph, editedFrom, updateGraph, calendarDraft, saveAsked])

  const handleDeleteGraph = useCallback(async () => {
    if (!selectedGraph) return
    setOutcome(null)
    try {
      const opened = await deleteGraph(selectedGraph.id)
      setSelectedGraph(null)
      setOutcome(
        `${quoted(selectedGraph.name)} was deleted. You can restore it from Deleted.` +
          (opened ? ` ${quoted(opened.name)} is open now.` : opened === null ? ' No graph is open now.' : '')
      )
    } catch (error) {
      reportApiError(`Couldn't delete "${selectedGraph.name}"`, error)
    } finally {
      setShowDeleteDialog(false)
    }
  }, [selectedGraph, deleteGraph, setOutcome])

  const dropBranchDialog = useCallback(() => {
    setShowBranchDialog(false)
    setBranchName('')
    setBranchDescription('')
  }, [])
  const { requestClose: closeBranchDialog, dialog: branchDiscardDialog } = useDiscardGuard(
    branchName.trim() !== '' || branchDescription.trim() !== '',
    dropBranchDialog
  )

  const openBranchDialog = useCallback(() => {
    if (!activeGraphId) return
    setBranchError(null)
    setMadeBefore(null)
    setBranchSource({ id: activeGraphId, name: activeGraph?.name ?? 'the active graph' })
    setShowBranchDialog(true)
  }, [activeGraphId, activeGraph?.name])

  const handleBranchGraph = useCallback(async () => {
    if (!branchSource || !branchName.trim()) return
    setBranchError(null)
    setMadeBefore(null)
    try {
      const description = branchDescription.trim()
      const made = await (description
        ? branchGraph(branchSource.id, branchName.trim(), { description })
        : branchGraph(branchSource.id, branchName.trim()))
      setBranchName('')
      setBranchDescription('')
      setShowBranchDialog(false)
      if (made?.madeFrom !== undefined) {
        setOutcome(
          `Branch ${quoted(made.name)} had been made already, from version ${made.madeFrom} of ${branchSource.name}. ` +
            `What was changed in ${branchSource.name} since then is not in it; branch again to have that too.`
        )
      }
    } catch (error) {
      setBranchError(branchFailureText(error, branchName))
      setMadeBefore(branchToOpen(error))
    }
  }, [branchSource, branchName, branchDescription, branchGraph, setOutcome])

  const handleSwitchAndClose = useCallback((graphId: string) => {
    leavingEdit(() => {
      setEditingGraph(null)
      setOutcome(null)
      setSwitchFailure(null)
      setSwitchingTo(graphId)
      // Closed once the graph is open: a refusal is said here, where it was asked for.
      const opening = openingRef.current
      switchGraphAsync(graphId)
        .then(() => {
          if (openingRef.current === opening) onClose()
        })
        .catch((error: unknown) => {
          const name = graphs.find((graph) => graph.id === graphId)?.name
          if (openingRef.current !== opening) {
            reportApiError(`Couldn’t switch to ${name ? quoted(name) : 'that graph'}`, error)
            return
          }
          const reason = error instanceof Error && error.message ? error.message : 'The server did not say why.'
          setSwitchFailure(`Couldn’t switch to ${name ? quoted(name) : 'that graph'}: ${reason}`)
        })
        .finally(() => setSwitchingTo(null))
    })
  }, [leavingEdit, switchGraphAsync, graphs, onClose, setOutcome])

  return (
    <ModalBase
      isOpen={isOpen}
      onClose={handleClose}
      title="Graph Manager"
      size="4xl"
      busy={isSavingEdit}
      // The deleted graphs are not the open one: what happens to that stops nothing there.
      graphNotice={activeTab !== 'deleted'}
    >
      {/* Two tabs across the top. As a 12rem column of their own (with a
          repeat of the open graph under them) they left that column mostly
          empty and took the width the lists needed. */}
      <div className="flex min-h-[24rem] flex-col lg:max-h-[70vh]">
        <div role="tablist" aria-label="Graph Manager sections" className="flex gap-1 border-b border-line">
          {(['graphs', 'branches', 'deleted'] as Tab[]).map(tab => (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={activeTab === tab}
              onClick={() => setActiveTab(tab)}
              className={`-mb-px shrink-0 border-b-2 px-3 py-2 text-sm font-medium capitalize transition-colors ${
                activeTab === tab ? 'border-selected text-ink' : 'border-transparent text-ink-secondary hover:text-ink'
              }`}
            >
              {tab}
            </button>
          ))}
          {activeGraph && (
            <span className="ml-auto min-w-0 self-center truncate pl-4 text-xs text-ink-muted max-sm:hidden">
              Open: <span className="font-medium text-ink-secondary">{activeGraph.name}</span>
              {headVersion !== null && <span> · Version <span className="font-mono-code">{headVersion}</span></span>}
            </span>
          )}
        </div>

        {/* Over the lists, not in them: the row it is about may be scrolled far down. */}
        {/* Focused by its name: the status inside says the words, once. */}
        <div
          ref={outcomeRef}
          role="group"
          aria-label="Result"
          tabIndex={-1}
          className={outcome ? 'mt-4 rounded-md border border-line bg-subtle p-3 text-sm text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected' : 'sr-only'}
        >
          <p role="status">{outcome?.text}</p>
        </div>
        {switchFailure && (
          <p role="alert" className="mt-4 rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-ink">
            {switchFailure}
          </p>
        )}

        {/* Main Content */}
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Tab Content */}
          <div className="flex-1 overflow-y-auto pt-4">
            {activeTab === 'graphs' && graphsUnavailable && (
              <LoadFailed
                what="the list of graphs"
                error={graphsError}
                onRetry={() => reloadGraphs?.()}
                isRetrying={isReloadingGraphs}
                className="mb-4"
              />
            )}
            {activeTab === 'graphs' && (
              <GraphsTab
                graphs={graphs}
                activeGraphId={activeGraphId}
                selectedGraph={selectedGraph}
                editingGraph={editingGraph}
                onSelect={handleSelectGraph}
                onEdit={handleEditGraph}
                onSaveEdit={handleSaveEdit}
                isSavingEdit={isSavingEdit}
                isCheckingDates={isCheckingDates}
                onCancelEdit={() => leavingEdit(() => setEditingGraph(null))}
                onEditChange={setEditingGraph}
                calendarDraft={calendarDraft}
                onSwitch={handleSwitchAndClose}
                switchingTo={switchingTo}
                onDelete={() => setShowDeleteDialog(true)}
                onBranch={openBranchDialog}
                onCreate={() => setShowCreateModal(true)}
              />
            )}

            {activeTab === 'branches' && branchesQuery.isError && !branches && (
              <LoadFailed
                what="this graph’s branches"
                error={branchesQuery.error}
                onRetry={() => void branchesQuery.refetch()}
                isRetrying={branchesQuery.isFetching}
              />
            )}
            {activeTab === 'branches' && !(branchesQuery.isError && !branches) && (
              <BranchesTab
                parent={activeGraph ?? null}
                branches={branches || []}
                activeGraphId={activeGraphId}
                isLoading={isLoadingBranches}
                onSwitch={handleSwitchAndClose}
                switchingTo={switchingTo}
                onCompare={setComparingBranchId}
                onCreateBranch={openBranchDialog}
              />
            )}

            {activeTab === 'deleted' && <DeletedGraphsTab graphs={graphs} onDone={setOutcome} />}
          </div>
        </div>
      </div>

      {/* Branch Dialog: a dialog of its own over the manager (focus in and
          back, Tab kept inside, Escape closes it -- not the manager) */}
      <ModalBase
        isOpen={showBranchDialog}
        graphId={branchSource?.id}
        onClose={closeBranchDialog}
        title="Create branch"
        size="md"
        busy={isBranching}
        footer={
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={closeBranchDialog}
              disabled={isBranching}
              className="px-4 py-2 text-sm text-ink-secondary hover:bg-subtle hover:text-ink rounded disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="graph-manager-branch-form"
              disabled={!branchName.trim() || isBranching}
              className="px-4 py-2 text-sm bg-baseline text-on-accent rounded hover:bg-baseline/90 disabled:opacity-50"
            >
              {isBranching ? 'Creating branch…' : 'Create branch'}
            </button>
          </div>
        }
      >
        {branchDiscardDialog}
        <form
          id="graph-manager-branch-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (!isBranching) void handleBranchGraph()
          }}
        >
          <p className="text-sm text-ink-secondary mb-4">
            The branch starts as a full copy of {branchSource?.name ?? 'the active graph'}, which stays as it is.
            Switch to the branch to explore the what-if.
          </p>
          <label htmlFor="graph-manager-branch-name" className="block text-sm font-medium text-ink mb-1">
            Branch name
          </label>
          <input
            id="graph-manager-branch-name"
            type="text"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            placeholder="e.g. Clerks Prevail"
            maxLength={255}
            className="w-full px-3 py-2 border border-line bg-card text-ink rounded mb-3 text-sm focus:outline-none focus:ring-2 focus:ring-selected"
          />
          <label htmlFor="graph-manager-branch-description" className="block text-sm font-medium text-ink mb-1">
            Description <span className="font-normal text-ink-muted">(optional)</span>
          </label>
          <textarea
            id="graph-manager-branch-description"
            value={branchDescription}
            onChange={(e) => setBranchDescription(e.target.value)}
            rows={2}
            className="w-full px-3 py-2 border border-line bg-card text-ink rounded mb-4 text-sm focus:outline-none focus:ring-2 focus:ring-selected"
          />
          {isBranching && <StillWorking late="A large graph can take a minute." />}
          {branchError && (
            <div role="alert" className="rounded border border-danger/40 bg-danger/10 p-2 text-sm text-ink">
              {branchError}
              <OpenMadeBranch
                branch={madeBefore}
                onOpen={(id) => {
                  dropBranchDialog()
                  handleSwitchAndClose(id)
                }}
              />
            </div>
          )}
        </form>
      </ModalBase>

      {/* An unsaved edit is about to be lost: closing, or going to another row. */}
      {leaveEdit && (
        <ConfirmDialog
          isOpen
          title="Discard your changes?"
          message={`Your changes to “${editedFrom?.name ?? ''}” have not been saved.`}
          confirmLabel="Discard"
          cancelLabel="Keep editing"
          variant="warning"
          onConfirm={() => {
            setLeaveEdit(null)
            leaveEdit()
          }}
          onCancel={() => setLeaveEdit(null)}
        />
      )}

      {calendarQuestion}

      {/* Delete Confirmation Dialog */}
      {showDeleteDialog && selectedGraph && (
        <DeleteGraphDialog
          graph={selectedGraph}
          graphs={graphs}
          activeGraphId={activeGraphId}
          isDeleting={isDeleting}
          onConfirm={handleDeleteGraph}
          onCancel={() => setShowDeleteDialog(false)}
        />
      )}

      {/* Branch Divergence / Comparison Explorer */}
      {comparingBranchId && (
        <BranchComparisonModal
          isOpen={Boolean(comparingBranchId)}
          onClose={() => setComparingBranchId(null)}
          // The baseline is the graph the branch was made from, whichever is open.
          initialCounterfactualGraphId={comparingBranchId}
        />
      )}

      {/* Create Graph Modal */}
      {showCreateModal && (
        <CreateGraphModal
          isOpen={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onCreate={handleCreateGraph}
          initialName={newGraph?.name}
          isCreating={isCreating}
        />
      )}
    </ModalBase>
  )
})

// Sub-components

interface GraphsTabProps {
  graphs: Graph[]
  activeGraphId: string | null
  selectedGraph: Graph | null
  editingGraph: Graph | null
  onSelect: (graph: Graph) => void
  onEdit: (graph: Graph) => void
  onSaveEdit: () => void
  /** The edit is being saved: Save is held until the server answers. */
  isSavingEdit?: boolean
  /** What its calendar would do to the graph's dates is being found out. */
  isCheckingDates?: boolean
  onCancelEdit: () => void
  onEditChange: (graph: Graph) => void
  /** The edit form's world calendar section. */
  calendarDraft: CalendarDraftState
  onSwitch: (graphId: string) => void
  /** The graph being switched to, until the server answers. */
  switchingTo: string | null
  onDelete: () => void
  onBranch: () => void
  onCreate: () => void
}

const GraphsTab = memo(function GraphsTab({
  graphs,
  activeGraphId,
  selectedGraph,
  editingGraph,
  onSelect,
  onEdit,
  onSaveEdit,
  isSavingEdit = false,
  isCheckingDates = false,
  onCancelEdit,
  onEditChange,
  calendarDraft,
  onSwitch,
  switchingTo,
  onDelete,
  onBranch,
  onCreate,
}: GraphsTabProps) {
  const changing = useKeyAccess('write:graphs')
  const making = useNewGraphAccess()
  const makingEmpty = useEmptyGraphAccess()
  // When an edit form closes (saved or cancelled), focus goes back to the
  // row's own button rather than dropping to the page.
  const lastEditedId = useRef<string | null>(null)
  const editingId = editingGraph?.id ?? null
  useEffect(() => {
    const previous = lastEditedId.current
    lastEditedId.current = editingId
    if (previous && editingId === null) {
      document.querySelector<HTMLElement>(`[data-graph-select="${CSS.escape(previous)}"]`)?.focus()
    }
  }, [editingId])

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <h3 className="font-display text-xl font-semibold text-ink">All graphs</h3>
        <div className="flex items-center gap-2">
          <button
            onClick={onCreate}
            {...gated(makingEmpty)}
            className="px-3 py-1.5 text-sm bg-baseline text-on-accent rounded hover:bg-baseline/90"
          >
            New Graph
          </button>
          <button
            onClick={onBranch}
            disabled={!activeGraphId}
            {...gated(making)}
            className="px-3 py-1.5 text-sm border border-divergence/60 text-ink rounded hover:bg-divergence/10 disabled:opacity-50"
          >
            Branch this graph
          </button>
        </div>
      </div>

      {/* Rows divided by rules, not a card per graph: inside the dialog's
          own panel that was a card in a card (in a card, for the Open pill). */}
      <div className="divide-y divide-line border-y border-line">
        {graphs.map(graph => (
          <div
            key={graph.id}
            data-graph-row
            aria-current={graph.id === activeGraphId ? 'true' : undefined}
            onClick={() => onSelect(graph)}
            className={`
              px-3 py-4 cursor-pointer transition-colors
              ${graph.id === activeGraphId ? 'bg-selected/10' : 'hover:bg-subtle'}
              ${selectedGraph?.id === graph.id ? 'ring-2 ring-inset ring-selected' : ''}
            `}
          >
            {editingGraph?.id === graph.id ? (
              // Edit Mode
              <div className="space-y-3" onClick={(e) => e.stopPropagation()}>
                <label htmlFor={`edit-graph-${graph.id}-name`} className="sr-only">Graph name</label>
                <input
                  id={`edit-graph-${graph.id}-name`}
                  type="text"
                  value={editingGraph.name}
                  onChange={(e) => onEditChange({ ...editingGraph, name: e.target.value })}
                  className="w-full px-2 py-1 border border-line rounded text-lg font-semibold"
                  autoFocus
                />
                <label htmlFor={`edit-graph-${graph.id}-description`} className="sr-only">Description</label>
                <textarea
                  id={`edit-graph-${graph.id}-description`}
                  value={editingGraph.description || ''}
                  onChange={(e) => onEditChange({ ...editingGraph, description: e.target.value })}
                  placeholder="Description..."
                  className="w-full px-2 py-1 border border-line rounded text-sm"
                  rows={2}
                />
                <label htmlFor={`edit-graph-${graph.id}-status`} className="sr-only">Status</label>
                <select
                  id={`edit-graph-${graph.id}-status`}
                  value={editingGraph.status}
                  onChange={(e) => onEditChange({ ...editingGraph, status: e.target.value as GraphStatus })}
                  className="px-2 py-1 border border-line rounded text-sm"
                >
                  <option value="active">Active</option>
                  <option value="archived">Archived</option>
                </select>
                <WorldCalendarFields
                  state={calendarDraft}
                  idPrefix={`edit-graph-${graph.id}`}
                  samplePosition={firstPosition(graph)}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={onSaveEdit}
                    // Not `disabled`: it keeps the focus if the save is refused (onSaveEdit runs one at a time).
                    aria-disabled={isSavingEdit || undefined}
                    {...gated(changing)}
                    className="px-3 py-1 bg-baseline text-on-accent rounded text-sm hover:bg-baseline/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                  >
                    {isSavingEdit ? 'Saving…' : isCheckingDates ? 'Checking dates…' : 'Save'}
                  </button>
                  <button
                    type="button"
                    onClick={onCancelEdit}
                    disabled={isSavingEdit}
                    className="px-3 py-1 border border-line rounded text-sm hover:bg-subtle disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              // Display Mode
              <>
                <div className="flex items-start justify-between">
                  <div>
                    {/* A branch by its own name, as in the graph selector, with
                        the history it branches from under it: the same branch
                        was "Clerks Prevail" in one place and "The Engine Age —
                        Clerks Prevail" in another. */}
                    <h4 className="text-base font-semibold text-ink">
                      {/* The row is clickable anywhere; this is its keyboard
                          way in. It shows the row's actions below. */}
                      <button
                        type="button"
                        data-graph-select={graph.id}
                        aria-expanded={selectedGraph?.id === graph.id}
                        aria-controls={`graph-actions-${graph.id}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          onSelect(graph)
                        }}
                        className="inline-flex items-start gap-1.5 rounded text-left hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
                      >
                        <RowChevron open={selectedGraph?.id === graph.id} />
                        {(() => {
                          const parent = graph.parentGraphId ? graphs.find(g => g.id === graph.parentGraphId) ?? null : null
                          return branchLabel(graph, parent)
                        })()}
                      </button>
                      {graph.branchName && graph.branchName !== branchLabel(graph, graphs.find(g => g.id === graph.parentGraphId) ?? null) && (
                        <span className="ml-2 text-xs text-ink-secondary border border-divergence/50 px-1.5 py-0.5 rounded">
                          {graph.branchName}
                        </span>
                      )}
                    </h4>
                    {graph.parentGraphId && (
                      <p className="mt-0.5 text-xs text-ink-secondary">
                        {graph.deletedParent
                          ? deletedParentText(graph.deletedParent)
                          : `Branch of ${graphs.find(g => g.id === graph.parentGraphId)?.name ?? 'another graph'}`}
                      </p>
                    )}
                    {graph.description && (
                      <p className="text-sm text-ink-muted mt-1">{graph.description}</p>
                    )}
                  </div>
                  {/* "Active" is the default status of every graph, so it says
                      nothing; the badge marks the exceptions and the open one. */}
                  {graph.id === activeGraphId ? (
                    // A status, not an action: a dot and "Open now", so it does
                    // not read as a button beside the real ones.
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-ink-secondary">
                      <span className="h-2 w-2 rounded-full bg-selected" aria-hidden="true" />
                      Open now
                    </span>
                  ) : graph.status !== 'active' ? (
                    <span className="shrink-0 rounded bg-subtle px-2 py-0.5 text-xs capitalize text-ink-secondary">
                      {graph.status}
                    </span>
                  ) : null}
                </div>
                
                <div className="flex items-center gap-4 mt-3 text-sm text-ink-muted">
                  <span>{graph.metadata.eventCount} events</span>
                  <span>{graph.metadata.arcCount} arcs</span>
                  <GraphHeadVersion graph={graph} />
                </div>

                {selectedGraph?.id === graph.id && (
                  <div id={`graph-actions-${graph.id}`} className="flex gap-2 mt-4 pt-3 border-t border-line" onClick={(e) => e.stopPropagation()}>
                    {graph.id !== activeGraphId && (
                      <button
                        onClick={() => onSwitch(graph.id)}
                        disabled={switchingTo !== null}
                        className="px-3 py-1 bg-baseline text-on-accent rounded text-sm hover:bg-baseline/90 disabled:opacity-50"
                      >
                        {switchingTo === graph.id ? 'Switching…' : 'Switch to Graph'}
                      </button>
                    )}
                    <button
                      onClick={() => onEdit(graph)}
                      {...gated(changing)}
                      className="px-3 py-1 border border-line rounded text-sm hover:bg-subtle"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={onDelete}
                      {...gated(changing)}
                      className="px-3 py-1 text-danger border border-danger/40 rounded text-sm hover:bg-danger/10"
                    >
                      Delete
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  )
})

interface BranchesTabProps {
  /** The graph these branch from, for their short names. */
  parent: Graph | null
  branches: Graph[]
  activeGraphId: string | null
  isLoading: boolean
  onSwitch: (graphId: string) => void
  /** The graph being switched to, until the server answers. */
  switchingTo: string | null
  onCompare?: (graphId: string) => void
  onCreateBranch: () => void
}

const BranchesTab = memo(function BranchesTab({
  parent,
  branches,
  activeGraphId,
  isLoading,
  onSwitch,
  switchingTo,
  onCompare,
  onCreateBranch,
}: BranchesTabProps) {
  const making = useNewGraphAccess()
  if (isLoading) {
    return <div className="text-center py-8 text-ink-muted">Loading branches...</div>
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <h3 className="font-display text-xl font-semibold text-ink">Branches</h3>
        <button
          onClick={onCreateBranch}
          {...gated(making)}
          className="px-3 py-1.5 text-sm border border-divergence/60 text-ink rounded hover:bg-divergence/10"
        >
          Create branch
        </button>
      </div>

      {branches.length === 0 ? (
        <div className="text-center py-8 text-ink-muted">
          No branches yet. Create a branch to explore alternative timelines.
        </div>
      ) : (
        <div className="divide-y divide-line border-y border-line">
          {branches.map(branch => (
            <div
              key={branch.id}
              data-graph-row
              aria-current={branch.id === activeGraphId ? 'true' : undefined}
              className={`
                px-3 py-4
                ${branch.id === activeGraphId ? 'bg-selected/10' : ''}
              `}
            >
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-base font-semibold text-ink">
                    {branchLabel(branch, parent)}
                  </h4>
                  <div className="text-sm text-ink-muted mt-1">
                    {branch.metadata.eventCount} events <GraphHeadVersion graph={branch} prefix=" · " />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => onCompare?.(branch.id)}
                    className="px-3 py-1 border border-divergence/60 text-ink rounded text-sm hover:bg-divergence/10 font-medium"
                    title="Compare branch against baseline"
                  >
                    Compare
                  </button>
                  {branch.id !== activeGraphId && (
                    <button
                      onClick={() => onSwitch(branch.id)}
                      disabled={switchingTo !== null}
                      className="px-3 py-1 bg-baseline text-on-accent rounded text-sm hover:bg-baseline/90 disabled:opacity-50"
                    >
                      {switchingTo === branch.id ? 'Switching…' : 'Switch'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
})

export default GraphManagerModal

/** Says that a row opens, and whether it is. */
function RowChevron({ open }: { open: boolean }) {
  return (
    <svg className={`mt-1 h-4 w-4 shrink-0 text-ink-muted transition-transform ${open ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
    </svg>
  )
}

/**
 * A graph's number in Version history (its head commit): the same number the
 * header badge, merge and restore use. `Graph.version` is an internal change
 * counter that runs ahead of it, so showing that here contradicted the header.
 */
function GraphHeadVersion({ graph, prefix = '' }: { graph: Graph; prefix?: string }) {
  const head = useGraphHeadVersion(graph.id, graph.version)
  // null: unknown, or nothing written yet. 0 is a version: all a branch or an import began with.
  if (head === null) return null
  return (
    <span>
      {prefix}Version <span className="font-mono-code">{head}</span>
    </span>
  )
}
