// Verifies VBT video isolation (vbt-videos/ subdir), keepUris protection, and awaiting File.write in stageForTracking.
import { deleteSavedVideos, persistVbtVideo, persistVideo, savedVideos, stageForTracking } from '../videos';

type MockFile = { uri: string; name: string; size: number; deleted: boolean; writeFinished: boolean };

const mockState = {
  files: new Map<string, MockFile>(),
  dirs: new Set<string>(),
  copied: [] as { from: string; to: string }[],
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
    get exists() {
      return mockState.dirs.has(this.uri);
    }
    get size() {
      let total = 0;
      for (const f of mockState.files.values()) {
        if (!f.deleted && f.uri.startsWith(`${this.uri}/`)) total += f.size;
      }
      return total;
    }
    create() {
      mockState.dirs.add(this.uri);
    }
    list() {
      const prefix = `${this.uri}/`;
      return [...mockState.files.values()]
        .filter((f) => !f.deleted && f.uri.startsWith(prefix))
        .map((f) => ({
          uri: f.uri,
          size: f.size,
          delete: () => {
            f.deleted = true;
          },
        }));
    }
    delete() {
      mockState.dirs.delete(this.uri);
      const prefix = `${this.uri}/`;
      for (const f of mockState.files.values()) {
        if (f.uri.startsWith(prefix)) f.deleted = true;
      }
    }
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
    async copy(dest: File) {
      mockState.copied.push({ from: this.uri, to: dest.uri });
      mockState.files.set(dest.uri, { uri: dest.uri, name: dest.name, size: 1024, deleted: false, writeFinished: true });
    }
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
    Paths: { document: 'file:///docs', cache: 'file:///cache' },
  };
});

beforeEach(() => {
  mockState.files.clear();
  mockState.dirs.clear();
  mockState.copied.length = 0;
  mockState.writeDeferred = null;
  mockState.writeResolved = false;
});

describe('media/videos', () => {
  it('awaits File.write() in stageForTracking before returning the staged page', async () => {
    let settled = false;
    const p = stageForTracking('file:///picked/clip.mp4', (v) => `<html>${v}</html>`).then((res) => {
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
    expect(res.page).toBe('file:///cache/bar-track/track.html');
  });

  it('stores new VBT videos in the isolated vbt-videos/ directory', async () => {
    const uri = await persistVbtVideo('file:///tmp/lift.mp4', 'vbt-1');
    expect(uri).toMatch(/^file:\/\/\/docs\/vbt-videos\/vbt-1-\d+\.mp4$/);

    const legacy = await persistVideo('file:///tmp/old.mov', 'old-1');
    expect(legacy).toMatch(/^file:\/\/\/docs\/videos\/old-1-\d+\.mov$/);
  });

  it('respects keepUris in savedVideos() and deleteSavedVideos() while keeping no-arg compatibility', async () => {
    mockState.dirs.add('file:///docs/videos');
    const keepUri = 'file:///docs/videos/vbt-keep.mp4';
    const oldUri = 'file:///docs/videos/cmj-old.mov';
    mockState.files.set(keepUri, { uri: keepUri, name: 'vbt-keep.mp4', size: 2000, deleted: false, writeFinished: true });
    mockState.files.set(oldUri, { uri: oldUri, name: 'cmj-old.mov', size: 3000, deleted: false, writeFinished: true });

    // No-arg backward compatible count/bytes
    await expect(savedVideos()).resolves.toEqual({ count: 2, bytes: 5000 });

    // With keepUris, protected files are excluded from count/bytes and preserved on delete
    const keep = new Set([keepUri]);
    await expect(savedVideos(keep)).resolves.toEqual({ count: 1, bytes: 3000 });

    await deleteSavedVideos(keep);
    expect(mockState.files.get(oldUri)?.deleted).toBe(true);
    expect(mockState.files.get(keepUri)?.deleted).toBe(false);
    await expect(savedVideos(keep)).resolves.toEqual({ count: 0, bytes: 0 });
    await expect(savedVideos()).resolves.toEqual({ count: 1, bytes: 2000 });

    // No-arg deleteSavedVideos removes everything remaining
    await deleteSavedVideos();
    expect(mockState.files.get(keepUri)?.deleted).toBe(true);
    await expect(savedVideos()).resolves.toEqual({ count: 0, bytes: 0 });
  });
});
