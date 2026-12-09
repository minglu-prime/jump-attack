// Verifies pickAndReadScreenshot aborts hung Gemini API calls after 25s via AbortController.
import { pickAndReadScreenshot } from '../visionImport';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/state/gemini', () => ({
  getGeminiKey: async () => 'test-key',
  hasVisionConsent: async () => true,
  setVisionConsent: async () => {},
  VISION_CONSENT_TITLE: 'title',
  visionConsentText: () => 'text',
}));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: async () => ({
    canceled: false,
    assets: [{ uri: 'file:///shot.jpg', base64: 'AAAA', mimeType: 'image/jpeg' }],
  }),
}));

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  jest.useRealTimers();
});

it('aborts a hung screenshot vision request after 25s and returns an error outcome', async () => {
  jest.useFakeTimers();
  globalThis.fetch = jest.fn((_url: unknown, init?: { signal?: AbortSignal }) => {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
    });
  }) as unknown as typeof fetch;

  const pending = pickAndReadScreenshot('recovery');
  await jest.advanceTimersByTimeAsync(25_100);
  const outcome = await pending;
  expect(outcome.status).toBe('error');
  if (outcome.status === 'error') {
    expect(outcome.problem).toContain('25s');
  }
});
