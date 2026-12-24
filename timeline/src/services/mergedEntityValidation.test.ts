import { describe, expect, it } from 'vitest';
import { validateMergedEntity } from './mergedEntityValidation';

describe('clearing a field in a combined record', () => {
  const target = { id: 'r1', cause_event_id: 'e1', evidence: 'a letter' };
  const clear = (field: string, source?: Record<string, unknown>) =>
    validateMergedEntity('relationship', target, { [field]: null }, source);

  it('is taking the source’s side of a field it does not have, or has as null', () => {
    expect(clear('evidence', { id: 'r1', cause_event_id: 'e1' })).toEqual([]);
    expect(clear('evidence', { id: 'r1', cause_event_id: 'e1', evidence: null })).toEqual([]);
  });

  it('is refused where both sides have a value, and where there is no source to take', () => {
    expect(clear('cause_event_id', { id: 'r1', cause_event_id: 'e2' })).toMatchObject([{ field: 'cause_event_id' }]);
    expect(clear('cause_event_id')).toMatchObject([{ field: 'cause_event_id' }]);
  });
});
