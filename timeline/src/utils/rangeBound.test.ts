import { describe, it, expect } from 'vitest';
import { afterBound, afterEvent, rangeBound } from './rangeBound';

const iso = (date: Date): string => date.toISOString();

describe('rangeBound', () => {
  it('reads a day, a month and a year as the whole of it, at the edge asked for', () => {
    expect(iso(rangeBound('1900', 'start'))).toBe('1900-01-01T00:00:00.000Z');
    expect(iso(rangeBound('1900', 'end'))).toBe('1900-12-31T23:59:59.999Z');
    expect(iso(rangeBound('1900-02', 'end'))).toBe('1900-02-28T23:59:59.999Z');
    expect(iso(rangeBound('1904-02', 'end'))).toBe('1904-02-29T23:59:59.999Z');
    expect(iso(rangeBound('1900-06-15', 'start'))).toBe('1900-06-15T00:00:00.000Z');
    expect(iso(rangeBound('1900-06-15', 'end'))).toBe('1900-06-15T23:59:59.999Z');
  });

  it('reads a bound with a time as that moment, at either edge', () => {
    for (const edge of ['start', 'end'] as const) {
      expect(iso(rangeBound('1900-06-15T12:30:00Z', edge))).toBe('1900-06-15T12:30:00.000Z');
      expect(iso(rangeBound('1900-06-15T12:30:00+02:00', edge))).toBe('1900-06-15T10:30:00.000Z');
    }
  });

  it('reads nothing else', () => {
    for (const text of ['', 'soon', '312', '1900-02-30', '12 May 1900'])
      expect(Number.isNaN(rangeBound(text, 'end').getTime()), text).toBe(true);
  });
});

describe('the first moment after', () => {
  it('a bound is past the whole period it names, and a time itself', () => {
    expect(iso(afterBound('1900', rangeBound('1900', 'end')))).toBe('1901-01-01T00:00:00.000Z');
    expect(iso(afterBound('1900-06-15T12:00:00Z', rangeBound('1900-06-15T12:00:00Z', 'end')))).toBe(
      '1900-06-15T12:00:00.000Z'
    );
  });

  it('an event is past the month or year it is dated to', () => {
    const event = (precision?: string) => ({
      timestamp: new Date('1871-05-01T00:00:00Z'),
      metadata: precision ? { datePrecision: precision } : {},
    });
    expect(iso(afterEvent(event()))).toBe('1871-05-01T00:00:00.000Z');
    expect(iso(afterEvent(event('month')))).toBe('1871-06-01T00:00:00.000Z');
    expect(iso(afterEvent(event('year')))).toBe('1872-01-01T00:00:00.000Z');
  });
});
