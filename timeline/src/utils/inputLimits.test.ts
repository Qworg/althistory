import { describe, it, expect } from 'vitest';
import { TEXT_LIMITS, fitText } from './inputLimits';

describe('fitText', () => {
  const limit = TEXT_LIMITS.evidence;

  it('leaves text within the limit as it is, and cuts longer text to the limit with an ellipsis', () => {
    expect(fitText('short', 'evidence')).toBe('short');
    const exact = 'x'.repeat(limit);
    expect(fitText(exact, 'evidence')).toBe(exact);
    const cut = fitText('x'.repeat(limit + 10), 'evidence');
    expect(cut).toHaveLength(limit);
    expect(cut.endsWith('…')).toBe(true);
  });

  it('never leaves half of a surrogate pair where the cut falls inside an emoji', () => {
    // The emoji's two code units straddle the cut (limit - 1): its high half would be the last unit kept.
    for (const offset of [2, 3]) {
      const text = 'x'.repeat(limit - offset) + '\u{1F30D}'.repeat(4);
      const cut = fitText(text, 'evidence');
      expect(cut.length).toBeLessThanOrEqual(limit);
      expect(cut.endsWith('…')).toBe(true);
      // Well-formed: no lone surrogate before the ellipsis.
      const kept = cut.slice(0, -1);
      const lastUnit = kept.charCodeAt(kept.length - 1);
      expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff, `offset ${offset}`).toBe(false);
      expect(encodeURIComponent(kept)).toBeTruthy();
    }
  });
});
