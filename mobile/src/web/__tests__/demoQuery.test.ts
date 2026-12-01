import { wantsDemo } from '../demoQuery';

describe('wantsDemo', () => {
  it('is the web link, and only the value 1', () => {
    expect(wantsDemo('?demo=1')).toBe(true);
    expect(wantsDemo('demo=1')).toBe(true);
    expect(wantsDemo('?lang=en&demo=1')).toBe(true);
    expect(wantsDemo('?demo=0')).toBe(false);
    expect(wantsDemo('?demo=true')).toBe(false);
    expect(wantsDemo('')).toBe(false);
  });
});
