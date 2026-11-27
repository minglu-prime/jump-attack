import type { Vec } from './gravity';

type MotionPermissionEvent = {
  requestPermission?: () => Promise<string>;
};

// expo-sensors' Accelerometer reports orientation angles on the web, and ExponentDeviceMotion.web.js lacks
// .addListener() in Expo SDK 58. Read gravity directly from the browser devicemotion event instead.
// Units are m/s²; only the direction matters.
export async function startGravity(onReading: (v: Vec) => void): Promise<{ remove: () => void } | null> {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || typeof DeviceMotionEvent === 'undefined') {
    return null;
  }
  const listener = (event: DeviceMotionEvent) => {
    const g = event.accelerationIncludingGravity;
    if (g && g.x != null && g.y != null && g.z != null) {
      onReading({ x: g.x, y: g.y, z: g.z });
    }
  };
  window.addEventListener('devicemotion', listener);
  return {
    remove: () => {
      window.removeEventListener('devicemotion', listener);
    },
  };
}

/** iOS Safari hides motion data until the user allows it, and only asks from a tap. */
export function needsMotionPermission(): boolean {
  return typeof DeviceMotionEvent !== 'undefined' && typeof (DeviceMotionEvent as unknown as MotionPermissionEvent).requestPermission === 'function';
}

export async function requestMotionPermission(): Promise<boolean> {
  if (typeof DeviceMotionEvent === 'undefined') return false;
  const request = (DeviceMotionEvent as unknown as MotionPermissionEvent).requestPermission;
  if (typeof request !== 'function') return true;
  try {
    return (await request()) === 'granted';
  } catch (error) {
    console.error('Failed to request device motion permission:', error);
    return false;
  }
}
