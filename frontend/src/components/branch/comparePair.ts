import type { Graph } from '@/types'

type GraphRef = Pick<Graph, 'id' | 'parentGraphId'> & Partial<Pick<Graph, 'status' | 'updatedAt' | 'deletedParent'>>

/** The graphs that can be compared: not a deleted one, nor a copy still being made. */
export function comparableGraphs<G extends GraphRef>(graphs: readonly G[]): G[] {
  return graphs.filter((graph) => graph.status !== 'deleted' && graph.status !== 'copying')
}

/**
 * The two sides to open on, for what the caller asked for and the open graph.
 *
 * A comparison is a branch against the graph it was made from, so a branch
 * goes on the branch side and its parent is the baseline; with the original
 * open, its newest branch is compared with it. A side that has no such graph
 * is left empty for the user to choose: any other graph is a guess, and a
 * merge starts from here.
 */
export function defaultPair(
  graphs: readonly GraphRef[],
  openId: string | null,
  given: { baseline?: string; branch?: string } = {}
): { baseline: string; branch: string } {
  const usable = comparableGraphs(graphs)
  const parentOf = (id: string): string | undefined => {
    const parent = usable.find((graph) => graph.id === id)?.parentGraphId
    return parent && usable.some((graph) => graph.id === parent) ? parent : undefined
  }
  const newestBranchOf = (id: string): string | undefined =>
    usable
      .filter((graph) => graph.parentGraphId === id && graph.id !== id)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0]?.id

  if (given.baseline) return { baseline: given.baseline, branch: given.branch ?? newestBranchOf(given.baseline) ?? '' }
  if (given.branch) return { baseline: parentOf(given.branch) ?? '', branch: given.branch }
  const open = openId && usable.some((graph) => graph.id === openId) ? openId : null
  if (!open) return { baseline: '', branch: '' }
  const parent = parentOf(open)
  if (parent) return { baseline: parent, branch: open }
  const newest = newestBranchOf(open)
  // Made from a graph that is deleted: the branch side, beside the note that says so.
  if (!newest && usable.find((graph) => graph.id === open)?.deletedParent) return { baseline: '', branch: open }
  return { baseline: open, branch: newest ?? '' }
}

/**
 * How the two are related by their branching: `branch` when the branch side
 * was made (at any remove) from the baseline, `reversed` when it is the other
 * way round, `siblings` when both were made from one graph, `unrelated` when
 * nothing joins them, and `unknown` when the list cannot say: it lacks one of
 * them, or a graph one of them was made from. Give it every graph, deleted ones too.
 */
export type PairRelation = 'branch' | 'reversed' | 'siblings' | 'unrelated' | 'unknown'

export function relationOf(graphs: readonly GraphRef[], baselineId: string, branchId: string): PairRelation {
  const byId = new Map(graphs.map((graph) => [graph.id, graph]))
  if (!byId.has(baselineId) || !byId.has(branchId)) return 'unknown'
  const line = (id: string): string[] => {
    const ids = [id]
    for (let parent = byId.get(id)?.parentGraphId; parent && !ids.includes(parent); parent = byId.get(parent)?.parentGraphId) {
      ids.push(parent)
    }
    return ids
  }
  const [baseline, branch] = [line(baselineId), line(branchId)]
  if (branch.includes(baselineId)) return 'branch'
  if (baseline.includes(branchId)) return 'reversed'
  if (branch.some((id) => baseline.includes(id))) return 'siblings'
  return [...baseline, ...branch].every((id) => byId.has(id)) ? 'unrelated' : 'unknown'
}
