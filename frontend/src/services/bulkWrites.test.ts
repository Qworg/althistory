import { describe, expect, it } from 'vitest'
import { bulkWriteOf } from './bulkWrites'

const post = (url: string, data: unknown = {}, headers = {}) => bulkWriteOf({ method: 'post', url, data: JSON.stringify(data), headers })

describe('bulkWriteOf', () => {
  it('knows the requests that change a graph whole', () => {
    expect(post('/import', { mode: 'merge', targetGraphId: 'g' })).toEqual({ what: 'Imported into this graph', graphId: 'g' })
    expect(post('/ingest/jobs/j1/approve')).toMatchObject({ what: 'Added the reviewed events' })
    expect(post('/inference/simulate', {}, { 'X-Graph-Id': 'g' })).toMatchObject({ graphId: 'g' })
    expect(post('/graphs/g/merge')).toMatchObject({ what: 'Merged a graph into this one', graphId: 'g' })
    expect(post('/graphs/g/rollback/3')).toMatchObject({ what: 'Restored an earlier version', graphId: 'g' })
  })

  it('leaves out what changes nothing here, and single edits', () => {
    expect(post('/import', { mode: 'create-new' })).toBeNull()
    expect(post('/import/preview')).toBeNull()
    expect(post('/graphs/g/merge', { dryRun: true })).toBeNull()
    expect(post('/inference/simulate', { dryRun: true })).toBeNull()
    expect(post('/events')).toBeNull()
    expect(bulkWriteOf({ method: 'get', url: '/import' })).toBeNull()
  })
})
