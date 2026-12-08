import { Directory, File, Paths } from 'expo-file-system';

const savedDir = () => new Directory(Paths.document, 'videos');
const vbtDir = () => new Directory(Paths.document, 'vbt-videos');

/**
 * Copies a recording out of the camera's temp folder. Marked clips are no longer copied (each slow-motion clip is
 * tens of MB and the original stays in the photo library), so only screens that must keep a recording use this.
 * Pass `subdir = 'vbt-videos'` (or call `persistVbtVideo`) so active VBT replays are isolated from legacy `/videos/`.
 */
export async function persistVideo(sourceUri: string, sessionId: string, subdir: 'videos' | 'vbt-videos' = 'videos'): Promise<string> {
  const dir = subdir === 'vbt-videos' ? vbtDir() : savedDir();
  dir.create({ intermediates: true, idempotent: true });
  const source = new File(sourceUri);
  const ext = source.extension ? (source.extension.startsWith('.') ? source.extension : `.${source.extension}`) : '.mov';
  const dest = new File(dir, `${sessionId}-${Date.now()}${ext}`);
  await source.copy(dest);
  return dest.uri;
}

/** Copies a VBT recording into its own isolated `vbt-videos/` folder so legacy video cleanup never deletes it. */
export function persistVbtVideo(sourceUri: string, sessionId: string): Promise<string> {
  return persistVideo(sourceUri, sessionId, 'vbt-videos');
}

/** The copies earlier versions kept of every marked clip, excluding any URIs still referenced in `keepUris`. */
export async function savedVideos(keepUris?: ReadonlySet<string>): Promise<{ count: number; bytes: number }> {
  const dir = savedDir();
  if (!dir.exists) return { count: 0, bytes: 0 };
  if (!keepUris || keepUris.size === 0) return { count: dir.list().length, bytes: dir.size ?? 0 };
  const removable = dir.list().filter((entry) => !keepUris.has(entry.uri));
  const bytes = removable.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  return { count: removable.length, bytes };
}

export async function deleteSavedVideos(keepUris?: ReadonlySet<string>): Promise<void> {
  const dir = savedDir();
  if (!dir.exists) return;
  if (!keepUris || keepUris.size === 0) {
    dir.delete();
    return;
  }
  const entries = dir.list();
  let kept = 0;
  for (const entry of entries) {
    if (keepUris.has(entry.uri)) {
      kept++;
      continue;
    }
    entry.delete();
  }
  if (kept === 0) dir.delete();
}

/**
 * Puts a clip and the page that tracks it in one fresh folder, so the WebView can be given read access to exactly
 * that folder and the page can load the clip by its name. Returns the page's file:// URI and the folder's.
 */
export async function stageForTracking(videoUri: string, page: (videoName: string) => string): Promise<{ page: string; dir: string }> {
  const dir = new Directory(Paths.cache, 'bar-track');
  if (dir.exists) dir.delete();
  dir.create({ intermediates: true, idempotent: true });
  const source = new File(videoUri);
  const ext = source.extension ? (source.extension.startsWith('.') ? source.extension : `.${source.extension}`) : '.mov';
  const clip = new File(dir, `clip-${Date.now()}${ext}`);
  await source.copy(clip);
  const html = new File(dir, 'track.html');
  await html.write(page(clip.name));
  return { page: html.uri, dir: dir.uri };
}
