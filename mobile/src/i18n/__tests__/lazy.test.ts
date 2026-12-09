describe('lazy dictionary loading', () => {
  it('does not load en or de dictionaries while language stays zh, and caches each on first use', () => {
    jest.isolateModules(() => {
      const loadEn = jest.fn(() => ({ en: { 我的: 'Me' } }));
      const loadDe = jest.fn(() => ({ de: { 我的: 'Ich' } }));
      jest.doMock('../en', loadEn);
      jest.doMock('../de', loadDe);

      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('..') as typeof import('..');
      expect(mod.tr('我的')).toBe('我的');
      const wrapped = mod.localized({ steps: ['我的'] }, 'steps');
      expect(wrapped.steps).toEqual(['我的']);
      expect(loadEn).not.toHaveBeenCalled();
      expect(loadDe).not.toHaveBeenCalled();

      mod.setLang('en');
      expect(mod.tr('我的')).toBe('Me');
      expect(mod.tr('我的')).toBe('Me');
      expect(loadEn).toHaveBeenCalledTimes(1);
      expect(loadDe).not.toHaveBeenCalled();

      mod.setLang('de');
      expect(mod.tr('我的')).toBe('Ich');
      expect(loadDe).toHaveBeenCalledTimes(1);
    });
  });
});
