import { Platform } from 'react-native';

/**
 * `?demo=1` on the web app. Read it only after this page holds the database (`turn === 'mine'`).
 * The first visit reloads once the service worker has added the COOP/COEP headers; `location.reload`
 * keeps the query string, so the flag is still here after that reload. It is removed only once demo
 * mode has actually opened, so a later refresh does not open it again and a failed open can be retried.
 */
let pending = false;

export function wantsDemo(search: string): boolean {
  const q = search.startsWith('?') ? search.slice(1) : search;
  return new URLSearchParams(q).get('demo') === '1';
}

export function urlWantsDemo(): boolean {
  if (Platform.OS !== 'web' || typeof location === 'undefined') return false;
  return wantsDemo(location.search);
}

/** Set once a demo link has been accepted, so a cloud restore that remounts the app opens it again. */
export function isDemoLinkPending(): boolean {
  return pending;
}

export function markDemoLink(): void {
  pending = true;
}

export function clearDemoLink(): void {
  pending = false;
}

export function stripDemoQuery(): void {
  if (Platform.OS !== 'web' || typeof location === 'undefined' || typeof history === 'undefined') return;
  const url = new URL(location.href);
  if (!url.searchParams.has('demo')) return;
  url.searchParams.delete('demo');
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
}
