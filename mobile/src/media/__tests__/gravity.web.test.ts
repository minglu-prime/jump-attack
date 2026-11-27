import { angleBetween } from '@/domain/mobility';
import { needsMotionPermission, requestMotionPermission, startGravity } from '@/media/gravity.web';

type MotionListener = (event: { accelerationIncludingGravity?: { x: number | null; y: number | null; z: number | null } | null }) => void;

type GlobalWithBrowser = {
  window?: {
    addEventListener: (type: string, listener: MotionListener) => void;
    removeEventListener: (type: string, listener: MotionListener) => void;
  };
  DeviceMotionEvent?: {
    requestPermission?: () => Promise<string>;
  };
};

const g = globalThis as unknown as GlobalWithBrowser;
const origWindow = g.window;
const origDeviceMotionEvent = g.DeviceMotionEvent;

let listeners: MotionListener[] = [];

function installWindow() {
  listeners = [];
  g.window = {
    addEventListener: jest.fn((type: string, listener: MotionListener) => {
      if (type === 'devicemotion') listeners.push(listener);
    }),
    removeEventListener: jest.fn((type: string, listener: MotionListener) => {
      if (type === 'devicemotion') {
        const idx = listeners.indexOf(listener);
        if (idx >= 0) listeners.splice(idx, 1);
      }
    }),
  };
}

function emitMotion(accelerationIncludingGravity: { x: number | null; y: number | null; z: number | null } | null | undefined) {
  for (const listener of [...listeners]) {
    listener({ accelerationIncludingGravity });
  }
}

beforeEach(() => {
  installWindow();
  g.DeviceMotionEvent = {};
});

afterEach(() => {
  g.window = origWindow;
  g.DeviceMotionEvent = origDeviceMotionEvent;
  jest.restoreAllMocks();
});

it('reads gravity directly from window devicemotion events and cleans up the listener', async () => {
  const seen: { x: number; y: number; z: number }[] = [];
  const sub = await startGravity((v) => seen.push(v));
  expect(sub).not.toBeNull();
  expect(g.window?.addEventListener).toHaveBeenCalledWith('devicemotion', expect.any(Function));
  expect(listeners).toHaveLength(1);

  // Phone flat (gravity along z), then tilted 90° onto its side (gravity along x), in m/s².
  emitMotion({ x: 0, y: 0, z: -9.81 });
  emitMotion({ x: -9.81, y: 0, z: 0 });
  // Events without full gravity coordinates are skipped.
  emitMotion(null);
  emitMotion({ x: 0, y: null, z: -9.81 });

  expect(seen).toHaveLength(2);
  expect(angleBetween(seen[0], seen[1])).toBeCloseTo(90);

  sub?.remove();
  expect(g.window?.removeEventListener).toHaveBeenCalledWith('devicemotion', expect.any(Function));
  expect(listeners).toHaveLength(0);

  emitMotion({ x: 0, y: -9.81, z: 0 });
  expect(seen).toHaveLength(2);
});

it('returns null when DeviceMotionEvent is missing', async () => {
  delete g.DeviceMotionEvent;
  const sub = await startGravity(jest.fn());
  expect(sub).toBeNull();
  expect(listeners).toHaveLength(0);
});

it('handles motion permission checks, denials, and errors safely', async () => {
  expect(needsMotionPermission()).toBe(false);
  await expect(requestMotionPermission()).resolves.toBe(true);

  const requestPermission = jest.fn(async () => 'granted');
  g.DeviceMotionEvent = { requestPermission };
  expect(needsMotionPermission()).toBe(true);
  await expect(requestMotionPermission()).resolves.toBe(true);
  expect(requestPermission).toHaveBeenCalledTimes(1);

  requestPermission.mockResolvedValueOnce('denied');
  await expect(requestMotionPermission()).resolves.toBe(false);

  const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  requestPermission.mockRejectedValueOnce(new Error('gesture required'));
  await expect(requestMotionPermission()).resolves.toBe(false);
  expect(errSpy).toHaveBeenCalled();

  delete g.DeviceMotionEvent;
  expect(needsMotionPermission()).toBe(false);
  await expect(requestMotionPermission()).resolves.toBe(false);
});
