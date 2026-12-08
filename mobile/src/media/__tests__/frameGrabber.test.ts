// Verifies stageForGrabbing awaits async File.write() before resolving.
import { stageForGrabbing } from '../frameGrabber';

const mockState = {
  writeDeferred: null as { resolve: () => void } | null,
  writeResolved: false,
};

jest.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(base: string | Directory, ...parts: string[]) {
      const root = typeof base === 'string' ? base.replace(/\/+$/, '') : base.uri.replace(/\/+$/, '');
      this.uri = [root, ...parts].join('/');
    }
    create() {}
  }

  class File {
    uri: string;
    name: string;
    extension: string;
    constructor(base: string | Directory, name?: string) {
      if (name != null) {
        const root = typeof base === 'string' ? base.replace(/\/+$/, '') : base.uri.replace(/\/+$/, '');
        this.uri = `${root}/${name}`;
        this.name = name;
      } else {
        this.uri = String(base);
        this.name = this.uri.split('/').pop() ?? '';
      }
      const dot = this.name.lastIndexOf('.');
      this.extension = dot >= 0 ? this.name.slice(dot) : '';
    }
    async copy() {}
    write(_content: string) {
      mockState.writeResolved = false;
      return new Promise<void>((resolve) => {
        mockState.writeDeferred = {
          resolve: () => {
            mockState.writeResolved = true;
            resolve();
          },
        };
      });
    }
  }

  return {
    Directory,
    File,
    Paths: { cache: 'file:///cache' },
  };
});

beforeEach(() => {
  mockState.writeDeferred = null;
  mockState.writeResolved = false;
});

it('awaits File.write() before resolving stageForGrabbing', async () => {
  let settled = false;
  const p = stageForGrabbing('file:///picked/jump.mov', (name) => `<html>${name}</html>`).then((res) => {
    settled = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 0));
  expect(mockState.writeDeferred).not.toBeNull();
  expect(settled).toBe(false);

  mockState.writeDeferred!.resolve();
  const res = await p;
  expect(settled).toBe(true);
  expect(mockState.writeResolved).toBe(true);
  expect(res.page).toMatch(/^file:\/\/\/cache\/jump-detect\/\d+\/grab\.html$/);
});
