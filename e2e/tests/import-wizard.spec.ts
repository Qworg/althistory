import { test, expect, type Page, type Route } from '@playwright/test'
import { installApiStub } from './support/api'

/**
 * The import wizard (Req 18, issue #143) in a real browser, against a stubbed
 * import API whose answers have the shapes `timeline/src/api/routes/import.ts`
 * and `ImportService` send.
 *
 * The flow #137 changed: a merge whose check finds a cause after its effect at
 * the dates the graph keeps (`CAUSAL_PARADOX`, `settleable: true`) is shown at
 * Validate as a warning, not a blocking error, because the choices made on the
 * Conflicts step may settle it; one choice applies to every conflict; and a
 * refused import, here an async job that failed, lists every reason and goes
 * Back to the choices that made it.
 */

const FIXED_NOW = '2024-01-02T00:00:00.000Z'

/**
 * An export of another telling of 1066, which redates two events the stubbed
 * graph holds (`evt-hastings`, `evt-stamford`) and adds one. Its own dates put
 * the cause before the effect; the graph's do not.
 */
function exportDocument(dates: { hastings: string; stamford: string }) {
  return {
    version: '1.0',
    metadata: {
      graphId: 'graph-retold',
      graphName: 'Hastings, retold',
      exportedAt: FIXED_NOW,
      sourceVersion: '1.0.0',
      graphVersion: 3,
      checksum: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    },
    data: {
      events: [
        {
          id: 'evt-hastings',
          description: 'Battle of Hastings',
          actor: 'William of Normandy',
          target: 'Harold Godwinson',
          timestamp: dates.hastings,
          metadata: { arcId: 'arc-norman-conquest' },
        },
        {
          id: 'evt-stamford',
          description: 'Battle of Stamford Bridge',
          actor: 'Harold Godwinson',
          target: 'Harald Hardrada',
          timestamp: dates.stamford,
          metadata: { arcId: 'arc-norman-conquest' },
        },
        {
          id: 'evt-fulford',
          description: 'Battle of Fulford',
          actor: 'Harald Hardrada',
          target: 'Edwin of Mercia',
          timestamp: '1066-09-20T09:00:00.000Z',
        },
      ],
      arcs: [],
      causalRelationships: [
        {
          id: 'rel-hastings-stamford',
          cause_event_id: 'evt-hastings',
          effect_event_id: 'evt-stamford',
          weight: 0.6,
          evidence: 'Harold marched north only once William had landed',
          confidence: 0.7,
          relationship_type: 'direct',
        },
      ],
      inferredPressures: [],
    },
  }
}

type ExportDocument = ReturnType<typeof exportDocument>

const counts = (events: number, arcs = 0, relationships = 0, pressures = 0) => ({ events, arcs, relationships, pressures })

function summaryOf(doc: ExportDocument) {
  const times = doc.data.events.map((event) => event.timestamp).sort()
  return {
    eventCount: doc.data.events.length,
    arcCount: doc.data.arcs.length,
    relationshipCount: doc.data.causalRelationships.length,
    pressureCount: doc.data.inferredPressures.length,
    crossRefCount: 0,
    temporalRange: { start: times[0], end: times[times.length - 1] },
    actors: [...new Set(doc.data.events.map((event) => event.actor))],
  }
}

/** The paradox the merge check finds at the graph's dates: the graph keeps Hastings (14 Oct) after Stamford Bridge (25 Sep). */
const SETTLEABLE_PARADOX = {
  path: '$.data.causalRelationships[0]',
  message: 'Causal paradox: cause event (evt-hastings) occurs after effect event (evt-stamford)',
  code: 'CAUSAL_PARADOX',
  settleable: true,
}

/** The preview of a merge: both redated events are ids the graph holds. */
function mergePreview(doc: ExportDocument) {
  const [hastings, stamford] = doc.data.events
  return {
    toCreate: counts(1, 0, 1),
    toUpdate: counts(0),
    toDelete: counts(0),
    conflicts: [
      {
        id: 'conflict-event-evt-hastings',
        type: 'duplicate-id',
        severity: 'error',
        entityType: 'event',
        entityId: 'evt-hastings',
        existingEntity: { id: 'evt-hastings', description: 'Battle of Hastings', timestamp: '1066-10-14T09:00:00.000Z' },
        incomingEntity: hastings,
        suggestedResolution: 'skip',
        message: 'Event with ID "evt-hastings" already exists',
      },
      {
        id: 'conflict-event-evt-stamford',
        type: 'duplicate-id',
        severity: 'error',
        entityType: 'event',
        entityId: 'evt-stamford',
        existingEntity: { id: 'evt-stamford', description: 'Battle of Stamford Bridge', timestamp: '1066-09-25T09:00:00.000Z' },
        incomingEntity: stamford,
        suggestedResolution: 'skip',
        message: 'Event with ID "evt-stamford" already exists',
      },
    ],
    warnings: [],
  }
}

function importResult(success: boolean, errors: unknown[] = []) {
  return {
    success,
    graphId: 'graph-main',
    graphVersion: success ? 2 : 1,
    imported: success ? counts(3, 0, 1) : counts(0),
    skipped: counts(0),
    deleted: counts(0),
    errors,
    warnings: [],
  }
}

interface ImportRequest {
  method: string
  path: string
  query: Record<string, string>
  body: unknown
}

type ImportAnswer = (request: ImportRequest, earlier: ImportRequest[]) => { status: number; body: unknown }

/**
 * Answers `/api/import/**` with `answer`, recording each request. Registered
 * after `installApiStub`, so it is consulted first; anything else falls
 * through to the shared stub.
 */
async function stubImportApi(page: Page, answer: ImportAnswer): Promise<ImportRequest[]> {
  const requests: ImportRequest[] = []
  await page.route(
    (url) => url.pathname.startsWith('/api/import'),
    async (route: Route) => {
      const request = route.request()
      const url = new URL(request.url())
      const recorded: ImportRequest = {
        method: request.method(),
        path: url.pathname.replace(/^\/api/, ''),
        query: Object.fromEntries(url.searchParams),
        body: request.postData() ? request.postDataJSON() : null,
      }
      const { status, body } = answer(recorded, [...requests])
      requests.push(recorded)
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    },
  )
  return requests
}

/** `POST /api/import/validate`: the document checked as a new graph (no query), or as a merge into the target. */
function validateAnswer(doc: ExportDocument, request: ImportRequest): { status: number; body: unknown } {
  const merge = request.query.mode === 'merge' && request.query.targetGraphId === 'graph-main'
  return {
    status: 200,
    body: { valid: !merge, errors: merge ? [SETTLEABLE_PARADOX] : [], warnings: [], summary: summaryOf(doc) },
  }
}

/**
 * Open the wizard, upload `doc`, validate it as a merge (with its warning) and
 * preview it, and stop on the Conflicts step with `conflicts` unresolved.
 */
async function toConflicts(page: Page, doc: ExportDocument, conflicts: number) {
  await page.goto('/')
  await expect(page.getByText('3 events · 1 arc')).toBeVisible()
  await page.getByRole('button', { name: 'Bring in history' }).click()
  await page.getByRole('menuitem', { name: /^Import an export file/ }).click()

  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Import an export file' })).toBeVisible()
  await expect(dialog.getByText('Into Main Timeline or as a new graph')).toBeVisible()

  // Upload: the file input the "Click to browse" button opens.
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'hastings-retold.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(doc)),
  })

  // Validate, as a new graph: nothing to settle.
  await expect(dialog.getByRole('heading', { name: 'Validation Results' })).toBeVisible()
  await expect(dialog.getByText('No problems found.')).toBeVisible()

  // As a merge, the graph's dates put the cause after its effect. The choices
  // on the Conflicts step may settle that, so it is a warning and Continue
  // stays open; shown as a blocking error, this fails.
  await dialog.getByRole('radio', { name: 'Merged into this graph' }).check()
  await expect(dialog.getByText('1 warning, listed below.')).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Validation Passed' })).toBeVisible()
  await expect(dialog.getByRole('region', { name: 'Why it cannot be imported' })).toHaveCount(0)
  const warnings = dialog.getByRole('region', { name: 'Warnings' })
  await expect(warnings).toContainText('1 link has a cause that is later than its effect, at the dates the graph has now.')
  await expect(warnings).toContainText('Your choices under Conflicts may put that right.')
  await expect(dialog.getByRole('button', { name: 'Continue to Preview' })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Continue to Preview' }).click()

  // Preview of the merge: ids the graph already holds.
  await expect(dialog.getByRole('heading', { name: 'Import Preview' })).toBeVisible()
  await expect(dialog.getByText(/^Imports into/)).toHaveText('Imports into Main Timeline')
  await expect(dialog.getByText(`${conflicts} records in the file differ from the graph’s and need your choice before importing.`)).toBeVisible()
  await dialog.getByRole('button', { name: 'Resolve Conflicts' }).click()

  // Conflicts: every one must be settled before the import.
  await expect(dialog.getByRole('heading', { name: 'Resolve Conflicts' })).toBeVisible()
  await expect(dialog.getByText(`0 / ${conflicts} resolved`)).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Continue to Import' })).toBeDisabled()
  return dialog
}

/** Open the wizard through to the import step, every conflict overwritten with Overwrite All. */
async function uploadAndValidateMerge(page: Page, doc: ExportDocument) {
  const dialog = await toConflicts(page, doc, 2)
  await dialog.getByRole('button', { name: 'Overwrite All' }).click()
  await expect(dialog.getByText('2 / 2 resolved')).toBeVisible()
  await dialog.getByRole('button', { name: 'Continue to Import' }).click()

  await expect(dialog.getByRole('heading', { name: 'Ready to Import', exact: true }).first()).toBeVisible()
  return dialog
}

const OVERWRITE_BOTH = {
  'conflict-event-evt-hastings': 'overwrite',
  'conflict-event-evt-stamford': 'overwrite',
}

test.describe('import wizard', () => {
  test('validates a merge with a settleable warning, previews, overwrites every conflict and imports', async ({ page }) => {
    const state = await installApiStub(page)
    const doc = exportDocument({ hastings: '1066-09-10T09:00:00.000Z', stamford: '1066-09-25T09:00:00.000Z' })
    const requests = await stubImportApi(page, (request) => {
      if (request.method === 'POST' && request.path === '/import/validate') return validateAnswer(doc, request)
      if (request.method === 'POST' && request.path === '/import/preview') return { status: 200, body: mergePreview(doc) }
      if (request.method === 'POST' && request.path === '/import') {
        return { status: 201, body: { ...importResult(true), async: false } }
      }
      return { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: `unstubbed ${request.method} ${request.path}` } } }
    })

    const dialog = await uploadAndValidateMerge(page, doc)
    await dialog.getByRole('button', { name: 'Start Import' }).click()

    await expect(dialog.getByRole('heading', { name: 'Import Complete' })).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'Import Successful' })).toBeVisible()
    await expect(dialog.getByText(/^Saved as version 2 of “.+”\./)).toBeVisible()
    await dialog.getByRole('button', { name: 'Done' }).click()
    await expect(dialog).toBeHidden()

    // What the wizard sent, step by step.
    const sent = requests.map((request) => `${request.method} ${request.path}`)
    expect(sent).toEqual([
      'POST /import/validate',
      'POST /import/validate',
      'POST /import/preview',
      // Again with the choices made, for the counts on the last step.
      'POST /import/preview',
      'POST /import',
    ])
    expect(requests[0]!.query).toEqual({})
    expect(requests[0]!.body).toEqual(doc)
    expect(requests[1]!.query).toEqual({ targetGraphId: 'graph-main', mode: 'merge' })
    expect(requests[2]!.body).toEqual({ data: doc, targetGraphId: 'graph-main', mode: 'merge' })
    for (const withChoices of [requests[3]!, requests[4]!]) {
      expect(withChoices.body).toEqual({
        data: doc,
        targetGraphId: 'graph-main',
        mode: 'merge',
        conflictResolution: 'manual',
        manualResolutions: OVERWRITE_BOTH,
      })
    }
    expect(state.unhandled).toEqual([])
  })

  test('lists why an async import was refused, and goes Back to the choices with them kept', async ({ page }) => {
    const state = await installApiStub(page)
    // Overwritten at the document's dates, both battles fall before their arc
    // begins, and the cause after its effect: refused when the import runs.
    const doc = exportDocument({ hastings: '1066-08-28T09:00:00.000Z', stamford: '1066-08-25T09:00:00.000Z' })
    const refusal = [
      {
        path: '$.data.events[0]',
        message: 'Event "evt-hastings" (1066-08-28T09:00:00.000Z) falls outside arc "Norman Conquest" (1066-09-01T00:00:00.000Z to 1066-12-31T23:59:59.000Z)',
        code: 'ARC_HIERARCHY_VIOLATION',
      },
      {
        path: '$.data.events[1]',
        message: 'Event "evt-stamford" (1066-08-25T09:00:00.000Z) falls outside arc "Norman Conquest" (1066-09-01T00:00:00.000Z to 1066-12-31T23:59:59.000Z)',
        code: 'ARC_HIERARCHY_VIOLATION',
      },
      {
        path: '$.data.causalRelationships[0]',
        message: 'Causal paradox: cause event (evt-hastings) occurs after effect event (evt-stamford)',
        code: 'CAUSAL_PARADOX',
      },
    ]
    const summary = `Import refused: ${refusal[0]!.path}: ${refusal[0]!.message} (and 2 more)`
    let jobPolls = 0
    const requests = await stubImportApi(page, (request, earlier) => {
      if (request.method === 'POST' && request.path === '/import/validate') return validateAnswer(doc, request)
      if (request.method === 'POST' && request.path === '/import/preview') return { status: 200, body: mergePreview(doc) }
      if (request.method === 'POST' && request.path === '/import') {
        // The first runs as a job (202) that the server refuses; the retry after
        // Back is answered at once.
        if (!earlier.some((sent) => sent.method === 'POST' && sent.path === '/import')) {
          return {
            status: 202,
            body: { success: true, async: true, jobId: 'import-job-1', message: 'Import started. Poll /api/import/jobs/:jobId for status.' },
          }
        }
        return { status: 201, body: { ...importResult(true), async: false } }
      }
      if (request.method === 'GET' && request.path === '/import/jobs/import-job-1') {
        jobPolls += 1
        const base = { id: 'import-job-1', createdAt: FIXED_NOW, startedAt: FIXED_NOW }
        if (jobPolls === 1) {
          return { status: 200, body: { ...base, status: 'processing', progress: 40, progressMessage: 'Importing events' } }
        }
        return {
          status: 200,
          body: {
            ...base,
            status: 'failed',
            progress: 100,
            progressMessage: 'Import failed',
            completedAt: FIXED_NOW,
            error: summary,
            result: importResult(false, refusal),
          },
        }
      }
      return { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: `unstubbed ${request.method} ${request.path}` } } }
    })

    const dialog = await uploadAndValidateMerge(page, doc)
    await dialog.getByRole('button', { name: 'Start Import' }).click()

    // The job is polled until it fails, and every reason is listed.
    await expect(dialog.getByRole('heading', { name: 'Import Failed' }).first()).toBeVisible()
    const reasons = dialog.getByRole('list', { name: 'Why the import was refused' })
    await expect(reasons).toContainText('2 events are dated outside the arc they are in.')
    await expect(reasons).toContainText('1 link has a cause that is later than its effect.')
    await expect(dialog.getByRole('alert')).toContainText('The import was refused, so nothing was imported.')
    expect(jobPolls).toBe(2)

    // Back goes one step, to the conflicts, with the choices that were made.
    await dialog.getByRole('button', { name: 'Back' }).click()
    await expect(dialog.getByRole('heading', { name: 'Resolve Conflicts' })).toBeVisible()
    await expect(dialog.getByText('2 / 2 resolved')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Continue to Import' })).toBeEnabled()
    // The error was the import step's; its reasons stay as a note on the
    // choices, until the next attempt.
    await expect(reasons).toHaveCount(0)
    const note = dialog.getByRole('region', { name: 'Why the last import was refused' })
    await expect(note).toContainText('The last import was refused.')
    // Focus went to the note, inside the dialog, not to <body> with the Back button.
    await expect(note).toBeFocused()
    await expect(note).toContainText('2 events are dated outside the arc they are in.')

    // Forward again, the next attempt sends the same choices.
    await dialog.getByRole('button', { name: 'Continue to Import' }).click()
    await dialog.getByRole('button', { name: 'Start Import' }).click()
    await expect(dialog.getByRole('heading', { name: 'Import Complete' })).toBeVisible()
    await expect(note).toHaveCount(0)

    const imports = requests.filter((request) => request.method === 'POST' && request.path === '/import')
    expect(imports).toHaveLength(2)
    for (const sent of imports) {
      expect(sent.body).toMatchObject({ mode: 'merge', conflictResolution: 'manual', manualResolutions: OVERWRITE_BOTH })
    }
    expect(state.unhandled).toEqual([])
  })

  test('one choice settles every conflict of an entity, and a refused sync import lists why', async ({ page }) => {
    const state = await installApiStub(page)
    const doc = exportDocument({ hastings: '1066-08-28T09:00:00.000Z', stamford: '1066-09-25T09:00:00.000Z' })
    // Hastings raises two conflicts, an id the graph holds and a date outside
    // its arc; the import settles the entity once, so one choice is both's.
    const preview = mergePreview(doc)
    preview.conflicts.splice(1, 0, {
      id: 'conflict-temporal-event-evt-hastings',
      type: 'temporal-violation',
      severity: 'error',
      entityType: 'event',
      entityId: 'evt-hastings',
      existingEntity: { id: 'arc-norman-conquest', name: 'Norman Conquest', start_time: '1066-09-01T00:00:00.000Z', end_time: '1066-12-31T23:59:59.000Z' } as never,
      incomingEntity: doc.data.events[0]!,
      suggestedResolution: 'skip',
      message: 'Temporal violation: event "evt-hastings" timestamp falls outside assigned arc "arc-norman-conquest" boundaries',
    })
    const refusal = [
      {
        path: '$.data.events[0]',
        message: 'Event "evt-hastings" (1066-08-28T09:00:00.000Z) falls outside arc "Norman Conquest" (1066-09-01T00:00:00.000Z to 1066-12-31T23:59:59.000Z)',
        code: 'ARC_HIERARCHY_VIOLATION',
      },
      {
        path: '$.data.causalRelationships[0]',
        message: 'Causal paradox: cause event (evt-hastings) occurs after effect event (evt-stamford)',
        code: 'CAUSAL_PARADOX',
      },
    ]
    const message = `The import was refused: ${refusal[0]!.message} (and 1 more)`
    const requests = await stubImportApi(page, (request) => {
      if (request.method === 'POST' && request.path === '/import/validate') return validateAnswer(doc, request)
      if (request.method === 'POST' && request.path === '/import/preview') return { status: 200, body: preview }
      if (request.method === 'POST' && request.path === '/import') {
        // A refused sync import (routes/import.ts): the error envelope, its
        // reasons in `details.errors`, the rest of the result beside it.
        const { errors: _errors, ...rest } = importResult(false, refusal)
        void _errors
        return {
          status: 400,
          body: {
            ...rest,
            async: false,
            error: {
              code: 'IMPORT_REFUSED',
              message,
              details: { errors: refusal },
              timestamp: FIXED_NOW,
              path: '/api/import',
              requestId: 'req-e2e-1',
            },
          },
        }
      }
      return { status: 404, body: { success: false, error: { code: 'NOT_FOUND', message: `unstubbed ${request.method} ${request.path}` } } }
    })

    const dialog = await toConflicts(page, doc, 3)
    /** The choice named `choice` on the row of the record `name` that says `text`. */
    const choose = (name: string, text: string, choice: 'Skip' | 'Overwrite' | 'Rename') =>
      dialog.getByRole('group', { name }).filter({ hasText: text }).getByRole('button', { name: choice, exact: true })

    // Overwrite on Hastings' id settles its date conflict too.
    await choose(doc.data.events[0]!.description, 'The graph has this event already', 'Overwrite').click()
    await expect(dialog.getByText('2 / 3 resolved')).toBeVisible()
    await choose(doc.data.events[1]!.description, 'The graph has this event already', 'Skip').click()
    await expect(dialog.getByText('3 / 3 resolved')).toBeVisible()
    // A change on the date conflict changes the id conflict with it.
    await choose(doc.data.events[0]!.description, 'It is dated outside the arc it is in, “Norman Conquest”.', 'Rename').click()
    await dialog.getByRole('button', { name: 'Continue to Import' }).click()
    await dialog.getByRole('button', { name: 'Start Import' }).click()

    const imports = () => requests.filter((request) => request.method === 'POST' && request.path === '/import')
    await expect.poll(() => imports().length).toBe(1)
    expect(imports()[0]!.body).toMatchObject({
      mode: 'merge',
      conflictResolution: 'manual',
      manualResolutions: {
        'conflict-event-evt-hastings': 'rename',
        'conflict-temporal-event-evt-hastings': 'rename',
        'conflict-event-evt-stamford': 'skip',
      },
    })

    // Refused at once: the message, and each reason under it.
    await expect(dialog.getByRole('heading', { name: 'Import Failed' }).first()).toBeVisible()
    await expect(dialog.getByRole('alert')).toContainText('The import was refused, so nothing was imported.')
    const reasons = dialog.getByRole('list', { name: 'Why the import was refused' })
    await expect(reasons).toContainText('1 event is dated outside the arc it is in.')
    await expect(reasons).toContainText('1 link has a cause that is later than its effect.')

    // Back to the choices, which are kept, with the reasons as a note.
    await dialog.getByRole('button', { name: 'Back' }).click()
    await expect(dialog.getByRole('heading', { name: 'Resolve Conflicts' })).toBeVisible()
    await expect(dialog.getByText('3 / 3 resolved')).toBeVisible()
    const note = dialog.getByRole('region', { name: 'Why the last import was refused' })
    await expect(note).toContainText('1 event is dated outside the arc it is in.')
    await expect(note).toBeFocused()
    expect(state.unhandled).toEqual([])
  })
})
