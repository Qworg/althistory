import { afterEach, describe, expect, it, vi } from 'vitest'
import { announceBulkWrite, BULK_WRITE_EVENT, bulkWriteOf } from './bulkWrites'

const post = (url: string, data: unknown = {}, headers = {}) => bulkWriteOf({ method: 'post', url, data: JSON.stringify(data), headers })

describe('bulkWriteOf', () => {
  it('knows the requests that change a graph whole', () => {
    expect(post('/import', { mode: 'merge', targetGraphId: 'g' })).toEqual({ what: 'Imported into this graph', graphId: 'g' })
    expect(post('/ingest/jobs/j1/approve', {}, { 'X-Graph-Id': 'g' })).toEqual({ what: 'Added the reviewed events', graphId: 'g' })
    expect(post('/inference/simulate', {}, { 'X-Graph-Id': 'g' })).toMatchObject({ graphId: 'g' })
    expect(post('/graphs/g/merge')).toMatchObject({ what: 'Merged a graph into this one', graphId: 'g' })
    expect(post('/graphs/g/rollback/3')).toMatchObject({ what: 'Restored an earlier version', graphId: 'g' })
  })

  it('leaves out what changes nothing here, and single edits', () => {
    expect(post('/import', { mode: 'create-new' })).toBeNull()
    expect(post('/import/preview')).toBeNull()
    expect(post('/ingest/jobs/j1/approve', { graphName: 'New' })).toBeNull()
    expect(post('/graphs/g/merge', { dryRun: true })).toBeNull()
    expect(post('/inference/simulate', { dryRun: true })).toBeNull()
    expect(post('/events')).toBeNull()
    expect(bulkWriteOf({ method: 'get', url: '/import' })).toBeNull()
  })
})

describe('announceBulkWrite', () => {
  const heard = vi.fn()
  const listen = (event: Event) => heard((event as CustomEvent).detail)
  window.addEventListener(BULK_WRITE_EVENT, listen)
  afterEach(() => heard.mockClear())
  const config = { method: 'post', url: '/import', data: JSON.stringify({ mode: 'merge', targetGraphId: 'g' }) }
  const poll = (id: string, status: string) => announceBulkWrite({ config: { method: 'get', url: `/import/jobs/${id}` }, status: 200, data: { status } })

  it('says a small import at once', () => {
    announceBulkWrite({ config, status: 201, data: { success: true, async: false } })
    expect(heard).toHaveBeenCalledExactlyOnceWith({ what: 'Imported into this graph', graphId: 'g' })
  })

  it('says a large import only once its job has completed, and once', () => {
    announceBulkWrite({ config, status: 202, data: { async: true, jobId: 'j1' } })
    poll('j1', 'processing')
    expect(heard).not.toHaveBeenCalled()
    poll('j1', 'completed')
    poll('j1', 'completed')
    expect(heard).toHaveBeenCalledExactlyOnceWith({ what: 'Imported into this graph', graphId: 'g' })
  })

  it('says nothing of one that failed or was cancelled, or was begun elsewhere', () => {
    for (const state of ['failed', 'cancelled']) {
      announceBulkWrite({ config, status: 202, data: { async: true, jobId: state } })
      poll(state, state)
    }
    poll('theirs', 'completed')
    expect(heard).not.toHaveBeenCalled()
  })
})
