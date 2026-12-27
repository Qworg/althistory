/**
 * The domain vocabulary shown in the "Help & reference" dialog.
 *
 * Definitions follow `frontend/PRODUCT.md` (Core domain terminology) and the
 * export format in `docs/export-format.md`; keep them short and neutral.
 */
export interface GlossaryEntry {
  id: string
  term: string
  /** Other words a reader might search for. */
  aliases?: readonly string[]
  definition: string
}

export const GLOSSARY: readonly GlossaryEntry[] = [
  {
    id: 'graph',
    term: 'Graph',
    aliases: ['timeline', 'history'],
    definition:
      'An isolated timeline history with its own events, arcs, causal links and versions. Every change applies to the active graph, which you switch from the header.',
  },
  {
    id: 'event',
    term: 'Event',
    definition:
      'A dated occurrence: a description, a timestamp, a confidence score, and who acted (the actor) on whom (the target).',
  },
  {
    id: 'arc',
    term: 'Arc',
    aliases: ['period', 'phase'],
    definition:
      'A named period with a start and an end that groups events. Arcs can nest, so a period can contain sub-periods.',
  },
  {
    id: 'actor-target',
    term: 'Actor and target',
    aliases: ['actor', 'target'],
    definition:
      'The actor is who acts in an event; the target is who is acted upon. Every event needs both. The Actor Perspective view follows one actor or target across the graph.',
  },
  {
    id: 'causal-link',
    term: 'Causal link',
    aliases: ['relationship', 'edge', 'link'],
    definition:
      'A directed relationship from a cause event to an effect event. Each link has a type (direct, indirect or contributory), a weight and a confidence.',
  },
  {
    id: 'explore-paths',
    term: 'Explore Paths',
    aliases: ['explore paths', 'causal chain', 'path exploration'],
    definition:
      'A Causal Graph tool that steps along the chains leading from the selected event, strongest first. It shows one step at a time, with the path number and depth, and closes back to the view you had.',
  },
  {
    id: 'suggested-links',
    term: 'Suggest Links',
    aliases: ['suggest links', 'suggested links', 'suggestions'],
    definition:
      'A Causal Graph tool that asks the server for likely cause-and-effect links from the selected event to its neighbours. Proposals are drawn dashed; accept or reject each one, and nothing is saved until you accept it.',
  },
  {
    id: 'direct',
    term: 'Direct link',
    definition: 'The cause brings about the effect without an intervening step.',
  },
  {
    id: 'indirect',
    term: 'Indirect link',
    definition: 'The cause leads to the effect through intermediate events or conditions.',
  },
  {
    id: 'contributory',
    term: 'Contributory link',
    definition: 'The cause is one of several factors that together bring about the effect.',
  },
  {
    id: 'weight',
    term: 'Weight',
    aliases: ['strength'],
    definition: 'How strongly a cause influences its effect, from 0 (negligible) to 1 (decisive).',
  },
  {
    id: 'confidence',
    term: 'Confidence',
    aliases: ['certainty', 'score'],
    definition:
      'How sure the record is, from 0 to 1. Events, causal links and inferred pressures each carry one; imported and generated material is a hypothesis until reviewed.',
  },
  {
    id: 'probable-speculative',
    term: 'Firm, probable and speculative',
    aliases: ['firm', 'probable', 'speculative', 'hypothesis'],
    definition:
      'How an event’s confidence is drawn on the timeline: firm from 0.75 (a filled mark), probable from 0.4 (a ring around a small core), speculative below that (an open, dashed ring). An event with no confidence recorded is drawn as firm.',
  },
  {
    id: 'timeline-bars',
    term: 'Bars on the timeline',
    aliases: ['bar', 'density', 'too many events', 'not loaded'],
    definition:
      'Where there are too many events to draw one by one, each bar counts the events in its stretch of time. A dashed bar counts events that are not loaded yet. Choose a bar, or zoom in, to see the events themselves.',
  },
  {
    id: 'causal-order',
    term: 'Causal-order invariant',
    aliases: ['paradox', 'temporal paradox', 'causal order'],
    definition:
      'A cause must happen at the same moment as or before its effect (cause ≤ effect). A cause dated strictly after its effect is a temporal paradox, and both the app and the server reject it.',
  },
  {
    id: 'inferred-pressure',
    term: 'Inferred pressure',
    aliases: ['pressure', 'economic', 'social', 'political', 'environmental'],
    definition:
      'An economic, social, political or environmental pressure that the system reads from the words of events near each other. It is only suggested, and drawn dashed, until you choose Keep; a kept one is part of the history, saved, exported and copied with it.',
  },
  {
    id: 'simulate-forward',
    term: 'Simulate forward',
    aliases: ['simulation', 'steps'],
    definition:
      'Extending a graph past its last event, in steps, driven by the pressures inferred from its history. What it adds is generated, not recorded: read it as a hypothesis.',
  },
  {
    id: 'thematic-layout',
    term: 'Thematic layout',
    aliases: ['thematic', 'chronological', 'actor layout'],
    definition:
      'An Actor Perspective arrangement that groups the actor’s events by role, against the Chronological layout that places them by date. Switch with the Layout control in the view, or the C and T keys.',
  },
  {
    id: 'settings',
    term: 'Settings',
    aliases: ['theme', 'dark mode', 'high contrast', 'layout', 'api keys'],
    definition:
      'The gear menu in the header. It holds the sidebar or top-bar layout, the light, dark or system theme, High contrast, and links to the API Keys manager and this browser’s key. Preferences are saved in this browser.',
  },
  {
    id: 'counterfactual',
    term: 'Counterfactual',
    aliases: ['alternate history', 'what if'],
    definition:
      'A history that did not happen but could have: what follows if one event had gone another way. Here it is a branch, set beside the baseline it departs from.',
  },
  {
    id: 'point-of-divergence',
    term: 'Point of divergence',
    aliases: ['PoD', 'divergence'],
    definition:
      'The earliest moment at which a counterfactual branch differs from its baseline. History before it is shared; after it the two may differ.',
  },
  {
    id: 'baseline',
    term: 'Baseline',
    definition: 'The graph a branch was forked from, which the branch is compared against.',
  },
  {
    id: 'branch',
    term: 'Branch',
    aliases: ['fork'],
    definition:
      'A fork of a graph made to explore a counterfactual. It starts as a full copy and remembers the graph it came from (its baseline), so the two can be compared and merged. Changing a branch never changes its baseline.',
  },
  {
    id: 'copy',
    term: 'Copy',
    aliases: ['duplicate'],
    definition:
      'An independent duplicate of a graph, or of part of it (a time range, or the events matching a filter). Unlike a branch it keeps no link to the original and is not listed among its branches.',
  },
  {
    id: 'world-calendar',
    term: 'World calendar',
    aliases: ['world', 'calendar', 'invented world', 'fictional calendar', 'month', 'era', 'day length'],
    definition:
      'A calendar of an invented world: its own months, festival days, leap years, eras and length of day. Set one when you create a graph, or with Graph > Calendar…; the graph’s dates are then written and read in it. A graph can have more than one.',
  },
  {
    id: 'version',
    term: 'Version',
    aliases: ['snapshot'],
    definition:
      'A snapshot of a graph, saved after every change and numbered from 0. In Graph › Versions you can name one, see what it holds and what differs from now, branch from it, or restore it.',
  },
  {
    id: 'deleted-graph',
    term: 'Deleted graph',
    aliases: ['restore', 'undelete', 'delete'],
    definition:
      'A graph you deleted keeps its events, arcs, links and versions, but is nowhere in the app except the Graph Manager’s Deleted section. Restore it there, or delete it permanently, with its backups and exports on the server, which cannot be undone.',
  },
  {
    id: 'bring-in-history',
    term: 'Bring in history',
    aliases: ['ingest', 'extract', 'extraction', 'review', 'import'],
    definition:
      'Adding events from elsewhere: extracted from text or Wikipedia, or imported from an export file. Extracted events are shown for review first, and only those you keep are written to the graph.',
  },
  {
    id: 'live-sync',
    term: 'Live sync',
    aliases: ['streaming', 'live'],
    definition:
      'A connection over which changes made elsewhere (another tab, a person, an agent) appear in the open graph as they happen. Your own edits are saved whether it is on or off.',
  },
  {
    id: 'merge',
    term: 'Merge',
    aliases: ['conflict'],
    definition:
      'Combining a branch into another graph. What only one of them changed or deleted since they last matched is taken as it is. Where both changed the same event, arc, link or pressure, or one deleted what the other changed, you choose which to keep before the merge is committed.',
  },
]

/** The first sentence of a term's definition, to explain a field where it is asked for. */
export function briefDefinition(id: string): string {
  const definition = GLOSSARY.find((entry) => entry.id === id)?.definition ?? ''
  return /^.*?\.(?=\s|$)/.exec(definition)?.[0] ?? definition
}

/** Case-insensitive match against the term, its aliases and its definition. */
export function filterGlossary(query: string, entries: readonly GlossaryEntry[] = GLOSSARY): GlossaryEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...entries]
  return entries.filter((entry) =>
    [entry.term, entry.definition, ...(entry.aliases ?? [])].some((text) =>
      text.toLowerCase().includes(needle)
    )
  )
}
