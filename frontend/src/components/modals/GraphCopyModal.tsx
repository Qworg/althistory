import React, { useState, useCallback, useId } from 'react'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { DEMO_MODE, NOT_IN_DEMO_TITLE } from '@/demo/flag'
import { useGraphCopy } from '@/hooks/useGraphCopy'
import { useActiveGraph, useBranchGraph, useSwitchGraph, type BranchMade } from '@/hooks/useGraphs'
import { StillWorking } from '@/components/ui/Waiting'
import { BranchCreated, OpenMadeBranch } from '@/components/branch/BranchOutcome'
import { branchFailureText, branchToOpen, type BranchMadeBefore } from '@/services/failureText'
import { useGlobalStore } from '@/stores/globalStore'
import { useEvents, useArcs, useEventSpan } from '@/hooks/useAPI'
import { TimeRangeSelector } from '@/components/filters/TimeRangeSelector'
import { ModalBase } from '@/components/modals/ModalBase'
import { useBoundGraphId } from '@/components/modals/useBoundGraphId'
import { useDiscardGuard } from '@/components/modals/useDiscardGuard'
import { EntityFilter } from '@/types'

interface GraphCopyModalProps {
  isOpen: boolean
  onClose: () => void
}

/**
 * What the dialog makes. A branch (POST /graphs/:id/branch) records the graph
 * it came from, so it is listed among that graph's branches; the three copies
 * (POST /graphs/copy) are independent graphs with no link back.
 */
type CopyType = 'branch' | 'full' | 'time_range' | 'filtered'

const EMPTY_FILTER: EntityFilter = {
  actors: [],
  targets: [],
  confidence_threshold: 0
}

/**
 * "Branch or copy this graph" (Graph menu, Shift+B).
 *
 * The default is a branch: a what-if fork of the whole graph that keeps the
 * active graph as its baseline. The other three options are plain copies,
 * named as copies, because that is all they are.
 */
export const GraphCopyModal: React.FC<GraphCopyModalProps> = ({ isOpen, onClose }) =>
  // Mounted only while open: every opening starts from a fresh form, and a
  // closed dialog runs no queries.
  isOpen ? <GraphCopyDialog onClose={onClose} /> : null

const GraphCopyDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  // The graph's entities, through React Query (the global store keeps none,
  // #95). Same query and key as the Timeline view, so it is usually cached.
  // The graph the dialog was opened on: what is branched or copied, whatever
  // the tab opens meanwhile.
  const boundGraphId = useBoundGraphId(true)
  const activeFilters = useGlobalStore((state) => state.activeFilters)
  const eventsQuery = useEvents({ limit: 1000 })
  const { data: events = [] } = eventsQuery
  // The time range's presets need the whole graph's span, which the list
  // (a thousand events at most) does not reach in a larger graph.
  const { data: eventSpan = null, error: eventSpanError } = useEventSpan()
  const arcsQuery = useArcs()
  const { data: arcs = [] } = arcsQuery
  // Without them the filter lists below are empty: said, not left to read as "none".
  const listFailure = [eventsQuery, arcsQuery].find((query) => query.error && !query.data)
  const {
    copyState,
    setCopyName,
    setSelectedTimeRange,
    setSelectedFilter,
    createFullCopy,
    createTimeRangeCopy,
    createFilteredCopy,
    isCreatingCopy
  } = useGraphCopy(boundGraphId)
  const { data: activeGraph } = useActiveGraph()
  const branchGraph = useBranchGraph()
  const switchGraph = useSwitchGraph()

  const nameId = useId()
  const descriptionId = useId()
  const kindLabelId = useId()

  const [selectedCopyType, setSelectedCopyType] = useState<CopyType>('branch')
  const [filterConfig, setFilterConfig] = useState<EntityFilter>(EMPTY_FILTER)
  const [branchDescription, setBranchDescription] = useState('')
  const [createdBranch, setCreatedBranch] = useState<BranchMade | null>(null)
  const [madeBefore, setMadeBefore] = useState<BranchMadeBefore | null>(null)
  const [branchError, setBranchError] = useState<string | null>(null)

  // Get unique actors and targets for filter options
  const uniqueActors = Array.from(new Set(events.map(e => e.actor))).sort()
  const uniqueTargets = Array.from(new Set(events.map(e => e.target))).sort()

  const graphName = activeGraph?.name ?? 'the active graph'
  // The graph's own counts are the whole graph; the lists above are capped by
  // the API's page size, so they are only the fallback while the graph loads.
  const eventCount = activeGraph?.metadata?.eventCount ?? events.length
  const arcCount = activeGraph?.metadata?.arcCount ?? arcs.length
  const countSummary = `${eventCount} ${eventCount === 1 ? 'event' : 'events'}, ${arcCount} ${arcCount === 1 ? 'arc' : 'arcs'}`
  const isBranch = selectedCopyType === 'branch'
  const isBusy = isCreatingCopy || branchGraph.isPending
  const trimmedName = copyState.copyName.trim()
  // A time-range copy needs a range that reads and runs forwards.
  const needsRange = selectedCopyType === 'time_range' && !copyState.selectedTimeRange
  // A filter that names nothing would be the whole graph: that is a full copy.
  const filterIsEmpty =
    selectedCopyType === 'filtered' &&
    !filterConfig.actors?.length &&
    !filterConfig.targets?.length &&
    !filterConfig.confidence_threshold
  const canSubmit =
    trimmedName.length > 0 && !isBusy && (!isBranch || !!activeGraph) && !needsRange && !filterIsEmpty
  const dirty =
    !createdBranch &&
    (trimmedName !== '' ||
      branchDescription.trim() !== '' ||
      copyState.selectedTimeRange !== null ||
      filterConfig !== EMPTY_FILTER)
  const { requestClose, dialog: discardDialog } = useDiscardGuard(dirty, onClose)

  const handleCreateBranch = useCallback(async () => {
    if (!activeGraph) return
    setBranchError(null)
    setMadeBefore(null)
    try {
      const branch = await branchGraph.mutateAsync({
        id: boundGraphId ?? activeGraph.id,
        data: {
          branchName: copyState.copyName.trim(),
          description: branchDescription.trim() || undefined
        }
      })
      setCreatedBranch(branch)
      setCopyName('')
    } catch (error) {
      setBranchError(branchFailureText(error, copyState.copyName))
      setMadeBefore(branchToOpen(error))
    }
  }, [activeGraph, boundGraphId, branchGraph, copyState.copyName, branchDescription, setCopyName])

  const handleCreateCopy = useCallback(async () => {
    try {
      switch (selectedCopyType) {
        case 'branch':
          await handleCreateBranch()
          // The dialog stays open to offer "Switch to branch".
          return
        case 'full':
          await createFullCopy()
          break
        case 'time_range':
          await createTimeRangeCopy()
          break
        case 'filtered':
          // Pass the configured filter directly rather than relying on the
          // store round-trip, which has not committed within this same tick.
          await createFilteredCopy(filterConfig)
          break
      }
      // A copy is announced by the completion notice, so the dialog closes.
      onClose()
    } catch (error) {
      // Don't close on error - let the hook handle error state
      console.error('Failed to create copy:', error)
    }
  }, [
    selectedCopyType,
    handleCreateBranch,
    createFullCopy,
    createTimeRangeCopy,
    createFilteredCopy,
    filterConfig,
    onClose
  ])

  const handleUseCurrentFilters = useCallback(() => {
    const currentFilter: EntityFilter = {
      actors: activeFilters.actors,
      targets: activeFilters.targets,
      confidence_threshold: activeFilters.confidenceThreshold
    }
    setFilterConfig(currentFilter)
    setSelectedFilter(currentFilter)
  }, [activeFilters, setSelectedFilter])

  const openBranch = useCallback((id: string) => {
    switchGraph.mutate(id)
    onClose()
  }, [switchGraph, onClose])

  const buttonBase =
    'inline-flex items-center justify-center rounded-md px-4 py-2 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'
  const primaryButton = `${buttonBase} bg-baseline text-on-accent hover:bg-baseline/80`
  const secondaryButton = `${buttonBase} border border-line bg-card text-ink-secondary hover:bg-subtle hover:text-ink`
  const fieldClass =
    'w-full px-3 py-2 border border-line bg-card text-ink rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-selected'

  // The demo branches a graph in the browser; the other copies are the server's.
  const onlyOnServer = (type: CopyType) => DEMO_MODE && type !== 'branch'

  const options: { value: CopyType; label: string; detail: string }[] = [
    {
      value: 'branch',
      label: 'Branch',
      detail: `A what-if fork of the whole graph (${countSummary}). It keeps ${graphName} as its baseline, so you can compare the two and merge the branch back later.`
    },
    {
      value: 'full',
      label: 'Full copy',
      detail: 'An independent duplicate of every event, arc and relationship, with no link back to this graph.'
    },
    {
      value: 'time_range',
      label: 'Time-range copy',
      detail: 'Only the events and arcs inside a time period, as an independent graph.'
    },
    {
      value: 'filtered',
      label: 'Filtered copy',
      detail: 'Only the events of the actors or targets you choose, with their arcs and the links between them, as an independent graph.'
    }
  ]

  const submitLabel = isBranch
    ? (branchGraph.isPending ? 'Creating branch…' : 'Create branch')
    : (isCreatingCopy ? 'Creating copy…' : 'Create copy')

  const footer = createdBranch ? (
    <div className="flex flex-wrap justify-end gap-3">
      <button type="button" onClick={onClose} className={secondaryButton}>
        Stay on {graphName}
      </button>
      <button type="button" onClick={() => openBranch(createdBranch.id)} className={primaryButton}>
        Switch to branch
      </button>
    </div>
  ) : (
    <div className="flex flex-wrap justify-end gap-3">
      <button type="button" onClick={requestClose} className={secondaryButton} disabled={isBusy}>
        Cancel
      </button>
      <button
        type="button"
        onClick={handleCreateCopy}
        disabled={!canSubmit}
        className={primaryButton}
      >
        {isBusy && (
          <svg className="animate-spin -ml-1 mr-2 h-4 w-4" fill="none" viewBox="0 0 24 24" aria-hidden="true">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
        )}
        {submitLabel}
      </button>
    </div>
  )

  return (
    <ModalBase
      isOpen
      graphId={boundGraphId}
      onClose={requestClose}
      title="Branch or copy this graph"
      size="2xl"
      footer={footer}
      busy={isBusy}
    >
      {discardDialog}
      {createdBranch ? (
        <div role="status" className="space-y-2 text-sm text-ink-secondary">
          <p className="text-ink">
            <BranchCreated branch={createdBranch} source={graphName} />
          </p>
          <p>{createdBranch.madeFrom === undefined && `${graphName} is unchanged. `}Switch to the branch to start changing its history.</p>
        </div>
      ) : (
        <div className="space-y-6">
          {/* What to make */}
          <div>
            <p id={kindLabelId} className="block text-sm font-medium text-ink mb-3">
              What to make
            </p>
            <div role="radiogroup" aria-labelledby={kindLabelId} className="space-y-3">
              {options.map((option) => (
                <label key={option.value} className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="radio"
                    name="copyType"
                    value={option.value}
                    checked={selectedCopyType === option.value}
                    onChange={(e) => setSelectedCopyType(e.target.value as CopyType)}
                    className="mt-1 accent-[var(--accent-selected)]"
                    disabled={isBusy || onlyOnServer(option.value)}
                  />
                  <span>
                    <span className="block text-sm font-medium text-ink">
                      {option.label}
                      {onlyOnServer(option.value) && <span className="font-normal text-ink-muted"> ({NOT_IN_DEMO_TITLE.toLowerCase()})</span>}
                    </span>
                    <span className="block text-sm text-ink-secondary">{option.detail}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          {/* Name */}
          <div>
            <label htmlFor={nameId} className="block text-sm font-medium text-ink mb-2">
              {isBranch ? 'Branch name' : 'Copy name'}
            </label>
            <input
              id={nameId}
              type="text"
              value={copyState.copyName}
              onChange={(e) => setCopyName(e.target.value)}
              placeholder={isBranch ? 'e.g. Clerks Prevail' : 'e.g. Engine Age (1840s only)'}
              required
              maxLength={255}
              className={fieldClass}
              disabled={isBusy}
            />
          </div>

          {/* Branch description */}
          {isBranch && (
            <div>
              <label htmlFor={descriptionId} className="block text-sm font-medium text-ink mb-2">
                Description <span className="font-normal text-ink-muted">(optional)</span>
              </label>
              <textarea
                id={descriptionId}
                value={branchDescription}
                onChange={(e) => setBranchDescription(e.target.value)}
                rows={2}
                placeholder="What changes in this branch?"
                className={fieldClass}
                disabled={isBusy}
              />
            </div>
          )}

          {isBranch && branchGraph.isPending && <StillWorking late="A large graph can take a minute." />}
          {isBranch && branchError && (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-200"
            >
              {branchError}
              <OpenMadeBranch branch={madeBefore} onOpen={openBranch} />
            </div>
          )}

          {/* Time range */}
          {selectedCopyType === 'time_range' && (
            <fieldset className="p-4 bg-subtle rounded-lg border border-line">
              <legend className="px-1 text-sm font-semibold text-ink">Time range</legend>
              <TimeRangeSelector
                value={copyState.selectedTimeRange}
                span={eventSpan}
                spanError={eventSpanError}
                onChange={setSelectedTimeRange}
                disabled={isBusy}
                showPresets={true}
              />
              {needsRange && (
                <p className="mt-3 text-xs text-ink-secondary">Choose a start and an end to make the copy.</p>
              )}
            </fieldset>
          )}

          {/* Filters */}
          {selectedCopyType === 'filtered' && (
            <fieldset className="p-4 bg-subtle rounded-lg border border-line">
              <legend className="px-1 text-sm font-semibold text-ink">Filters</legend>
              <div className="flex justify-end mb-3">
                <button
                  type="button"
                  onClick={handleUseCurrentFilters}
                  className="text-sm text-baseline hover:underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-selected rounded"
                  disabled={isBusy}
                >
                  Use current filters
                </button>
              </div>

              {listFailure && (
                <LoadFailed
                  what="this graph’s actors, targets and arcs"
                  error={listFailure.error}
                  isRetrying={eventsQuery.isFetching || arcsQuery.isFetching}
                  onRetry={() => {
                    if (eventsQuery.error) void eventsQuery.refetch()
                    if (arcsQuery.error) void arcsQuery.refetch()
                  }}
                  className="mb-4"
                />
              )}

              <div className="space-y-4">
                {/* Actors Filter */}
                <div>
                  <label htmlFor="actors-select" className="block text-sm font-medium text-ink mb-2">
                    Actors
                  </label>
                  <select
                    id="actors-select"
                    multiple
                    value={filterConfig.actors || []}
                    onChange={(e) => {
                      const selected = Array.from(e.target.selectedOptions, option => option.value)
                      setFilterConfig(prev => ({ ...prev, actors: selected }))
                    }}
                    aria-describedby="actors-help"
                    className={`${fieldClass} h-24`}
                    disabled={isBusy}
                  >
                    {uniqueActors.map(actor => (
                      <option key={actor} value={actor}>
                        {actor}
                      </option>
                    ))}
                  </select>
                  <p id="actors-help" className="text-xs text-ink-muted mt-1">
                    Hold Ctrl/Cmd to select multiple actors
                  </p>
                </div>

                {/* Targets Filter */}
                <div>
                  <label htmlFor="targets-select" className="block text-sm font-medium text-ink mb-2">
                    Targets
                  </label>
                  <select
                    id="targets-select"
                    multiple
                    value={filterConfig.targets || []}
                    onChange={(e) => {
                      const selected = Array.from(e.target.selectedOptions, option => option.value)
                      setFilterConfig(prev => ({ ...prev, targets: selected }))
                    }}
                    aria-describedby="targets-help"
                    className={`${fieldClass} h-24`}
                    disabled={isBusy}
                  >
                    {uniqueTargets.map(target => (
                      <option key={target} value={target}>
                        {target}
                      </option>
                    ))}
                  </select>
                  <p id="targets-help" className="text-xs text-ink-muted mt-1">
                    Hold Ctrl/Cmd to select multiple targets
                  </p>
                </div>

                {/* Confidence Threshold */}
                <div>
                  <label htmlFor="confidence-threshold" className="block text-sm font-medium text-ink mb-2">
                    Least confidence a link needs: <span className="font-mono-code">{(filterConfig.confidence_threshold ?? 0).toFixed(1)}</span>
                  </label>
                  <input
                    id="confidence-threshold"
                    type="range"
                    min="0"
                    max="1"
                    step="0.1"
                    value={filterConfig.confidence_threshold ?? 0}
                    onChange={(e) => setFilterConfig(prev => ({
                      ...prev,
                      confidence_threshold: parseFloat(e.target.value)
                    }))}
                    aria-describedby="confidence-help"
                    className="w-full accent-[var(--accent-selected)]"
                    disabled={isBusy}
                  />
                  <div className="flex justify-between text-xs text-ink-muted mt-1">
                    <span className="font-mono-code">0.0 (every link)</span>
                    <span className="font-mono-code">1.0 (certain)</span>
                  </div>
                  <p id="confidence-help" className="text-xs text-ink-muted mt-1">
                    Causal links less sure than this are left out. It does not leave out events.
                  </p>
                </div>
              </div>
            </fieldset>
          )}

          {filterIsEmpty && (
            <p role="status" className="text-sm text-ink-secondary">
              Choose an actor, a target or a confidence to filter by. To copy everything, choose Full copy.
            </p>
          )}
        </div>
      )}
    </ModalBase>
  )
}
