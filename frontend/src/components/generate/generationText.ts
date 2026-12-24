/** What a generation run is said to be, in a person's words. The server's own name graph ids. */

import { countNoun, joinList, quoted } from '@/components/branch/branchUi'
import type { GenerationCounts, GenerationKind } from '@/types/generation'
import type { Run } from './generationJobs'

const KIND_NAMES: Record<GenerationKind, string> = {
  timeline: 'The new history',
  branch: 'The branch',
  expand: 'The filled-in stretch',
}

/** What the person called a run, or what it is when its name isn't known: a heading. */
export function runTitle({ job, name }: Pick<Run, 'job' | 'name'>): string {
  // An expansion's result is named for its kind, not for the graph it went into.
  return name ?? (job.kind === 'expand' ? undefined : job.result?.graphName) ?? KIND_NAMES[job.kind]
}

/** The same in a sentence: "“Engines at sea”", "The branch". */
export function runName(run: Pick<Run, 'job' | 'name'>): string {
  const title = runTitle(run)
  return title === KIND_NAMES[run.job.kind] ? title : quoted(title)
}

/** "8 events, 2 arcs and 7 links", or "nothing". */
export function countsText({ events, arcs, relationships }: GenerationCounts): string {
  const parts = [
    ...(events > 0 ? [countNoun(events, 'event')] : []),
    ...(arcs > 0 ? [countNoun(arcs, 'arc')] : []),
    ...(relationships > 0 ? [countNoun(relationships, 'link')] : []),
  ]
  return parts.length === 0 ? 'nothing' : joinList(parts)
}

const wroteAnything = ({ events, arcs, relationships }: GenerationCounts): boolean => events + arcs + relationships > 0

/** A server message with the graph's id taken out of it. */
export function withoutIds(message: string): string {
  return message
    .replace(/\bgraph graph_[\w-]+/g, 'this graph')
    .replace(/\s*\(graph [\w-]+\)/g, '')
    .replace(/["'“”]?graph_[\w-]+["'“”]?/g, 'the graph')
}

/** How a run that ended came out: one or two sentences. */
export function outcomeText(run: Run): string {
  const { job } = run
  const wrote = countsText(job.written)
  if (job.status === 'failed') {
    const why = withoutIds(job.error ?? job.message).replace(/([^.!?…])$/, '$1.')
    return `It failed. ${why} ${wroteAnything(job.written) ? `What it had written stays: ${wrote}.` : 'Nothing was written.'}`
  }
  if (job.status === 'cancelled') {
    if (wroteAnything(job.written)) return `Cancelled. What it had written stays: ${wrote}.`
    return job.graphId && job.kind !== 'expand'
      ? 'Cancelled before any event was written. The graph it had made is there; delete it in the Graph Manager if you don’t want it.'
      : 'Cancelled. Nothing was written.'
  }
  const dropped = job.result?.droppedLaterEvents ?? 0
  return `Wrote ${wrote}.${dropped > 0 ? ` ${countNoun(dropped, 'later event')} of the original ${dropped === 1 ? 'was' : 'were'} left out.` : ''}`
}

/** Who wrote the events, for a run that wrote any. */
export function sourceText(run: Run): string | null {
  const { source, result, kind, status } = run.job
  if (status !== 'completed' || !source) return null
  if (source === 'model') return 'A language model wrote the events. They are invented, not researched.'
  if (kind === 'expand') return 'The events are placeholders for you to rewrite. No language model was used.'
  return result?.modelError
    ? `The language model’s answer couldn’t be used (${result.modelError.replace(/[.\s]+$/, '')}), so the events are template placeholders for you to rewrite.`
    : 'The events are template placeholders for you to rewrite. No language model was used.'
}

/** The notice of a run that ended while its panel was closed. */
export function runEndNotice(run: Run): string {
  const name = runName(run)
  const where = 'Open Generate again to go to it.'
  if (run.job.status === 'completed') return `${name} is ready. ${outcomeText(run)} ${where}`
  return `${name}: ${outcomeText(run)} ${where}`
}
