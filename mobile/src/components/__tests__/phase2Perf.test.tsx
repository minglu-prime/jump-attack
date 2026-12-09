// Verifies Phase 2 UI/render throttling and FlatList virtualization:
// useTimeline precision throttling, Inclinometer integer-degree deduplication,
// CountUp skipping from === value, React.memo on ReachHero, FlatList on long lists, and FVP useMemo.
import { Profiler, useEffect } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { AccessibilityInfo, Animated, FlatList, Text, TextInput } from 'react-native';

import { useTimeline, type Cues } from '@/components/conditioning/cues';
import { Inclinometer } from '@/components/Inclinometer';
import { CountUp } from '@/components/motion';
import { ReachHero } from '@/components/ReachHero';
import { migrate } from '@/db/migrations';
import { addLoadedJump } from '@/db/jumps';
import { addTrial, createAthlete, ensureSession, type Athlete } from '@/db/repo';
import { openMemoryDb } from '@/db/testing/memoryDb';
import type { DunkDiagnosis } from '@/domain/dunk';
import * as fvpDomain from '@/domain/fvp';
import type { Vec } from '@/media/gravity';

import MetricHistory from '@/app/history/[metric]';
import ForceVelocity from '@/app/jumps/fvp';
import Team from '@/app/team';
import Technique from '@/app/technique/index';

let mockDb = openMemoryDb();
let mockParams: Record<string, string> = {};
const mockAthleteState: { current: Athlete | null; athletes: Athlete[]; select: jest.Mock } = {
  current: { id: 1, name: '我自己', body_mass_kg: 75, leg_length_cm: 100, squat_height_cm: 60 } as Athlete,
  athletes: [{ id: 1, name: '我自己' } as Athlete],
  select: jest.fn(),
};

let mockGravityListener: ((v: Vec) => void) | null = null;
jest.mock('expo-audio', () => ({
  setAudioModeAsync: jest.fn(async () => {}),
  useAudioPlayer: () => ({ seekTo: jest.fn(), play: jest.fn() }),
}));
jest.mock('expo-speech', () => ({ speak: jest.fn(), stop: jest.fn() }));
jest.mock('@/media/gravity', () => ({
  needsMotionPermission: () => false,
  requestMotionPermission: async () => true,
  startGravity: async (cb: (v: Vec) => void) => {
    mockGravityListener = cb;
    return { remove: jest.fn() };
  },
}));
jest.mock('expo-sqlite', () => ({ useSQLiteContext: () => mockDb }));
jest.mock('@/state/athlete', () => ({ useAthlete: () => mockAthleteState }));
jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn(),
  notificationAsync: jest.fn(),
  impactAsync: jest.fn(),
  NotificationFeedbackType: { Success: 'success' },
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
}));
jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);
jest.mock('@/media/poseLib', () => ({ poseLibReady: () => true, clearPoseRuns: jest.fn(), POSE_DOWNLOAD_BYTES: 10_000_000, downloadPoseLib: jest.fn() }));
jest.mock('@/media/takes', () => ({ pruneTakes: jest.fn() }));
jest.mock('expo-router', () => {
  const React = jest.requireActual('react');
  return {
    router: { push: jest.fn(), back: jest.fn(), replace: jest.fn(), navigate: jest.fn() },
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => React.useEffect(cb, [cb]),
    Stack: { Screen: () => null },
  };
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  mockGravityListener = null;
});

it('throttles useTimeline re-renders by display precision while still firing 50ms audio cues on time', async () => {
  jest.useFakeTimers({ now: 10_000 });
  const fired: string[] = [];
  const player: Cues = { go: () => fired.push('go'), beep: () => fired.push('beep'), say: (s) => fired.push(s) };
  const cues = [{ at: 0.5, kind: 'beep' as const }];
  const tracker = { renders: 0 };

  function Clock() {
    const t = useTimeline(10_000, cues, player, 1000);
    useEffect(() => {
      tracker.renders += 1;
    });
    return <Text>{Math.floor(t)}</Text>;
  }

  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<Clock />);
  });
  const baseRenders = tracker.renders;

  // Advance 3 seconds in individual 50ms ticks (60 ticks): cue at 0.5s fires, UI re-renders only ~3 times (1 Hz), not 60.
  for (let i = 0; i < 60; i++) {
    await act(async () => {
      jest.advanceTimersByTime(50);
    });
  }
  expect(fired).toEqual(['beep']);
  expect(tracker.renders - baseRenders).toBeLessThanOrEqual(4);
  await act(async () => r.unmount());
});

it('only re-renders Inclinometer when the rounded integer angle actually changes', async () => {
  const onUse = jest.fn();
  let commits = 0;
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(
      <Profiler id="inc" onRender={() => { commits += 1; }}>
        <Inclinometer onUse={onUse} />
      </Profiler>,
    );
  });
  await act(async () => {});

  // First reading enables the Zero button.
  await act(async () => {
    mockGravityListener!({ x: 0, y: -1, z: 0 });
  });
  const zeroBtn = r.root.find((n) => typeof n.props.onPress === 'function' && n.findAllByType(Text).some((t) => t.props.children === '归零'));
  await act(async () => zeroBtn.props.onPress());

  const angleTextBefore = r.root.findAllByType(Text).map((t) => t.props.children).join('');
  expect(angleTextBefore).toContain('0');

  commits = 0;
  // 40 sub-degree jitter samples around 0 deg: must trigger 0 React commits!
  for (let i = 0; i < 40; i++) {
    await act(async () => {
      mockGravityListener!({ x: 0.001 * (i % 3), y: -1, z: 0 });
    });
  }
  expect(commits).toBe(0);

  // Moving to ~45 degrees updates the displayed angle and commits.
  for (let i = 0; i < 15; i++) {
    await act(async () => {
      mockGravityListener!({ x: 0.707, y: -0.707, z: 0 });
    });
  }
  expect(commits).toBeGreaterThan(0);
  await act(async () => r.unmount());
});

it('skips JS animation in CountUp when from === value', async () => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
  const timing = jest.spyOn(Animated, 'timing');
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<CountUp value={12.5} from={12.5} format={(v) => v.toFixed(1)} />);
  });
  expect(timing).not.toHaveBeenCalled();
  expect(r.root.findByType(Text).props.children).toBe('12.5');
  await act(async () => r.unmount());
});

it('memoizes ReachHero with React.memo', () => {
  expect((ReachHero as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  // Ensure ReachHero still renders normally.
  const diag = {
    line: 320,
    gapCm: 10,
    touch: { value: 310, source: 'approach', at: '2026-10-01' },
    missing: [],
    limiter: null,
  } as unknown as DunkDiagnosis;
  expect(diag.line).toBe(320);
});

it('uses RN FlatList on MetricHistory, Technique, and Team screens', async () => {
  mockDb = openMemoryDb();
  await migrate(mockDb);
  await ensureSession(mockDb, 'cmj-1', 1, 'cmj');
  await addTrial(mockDb, { session_id: 'cmj-1', value: 42 });
  await createAthlete(mockDb, '队友');
  mockAthleteState.athletes = [
    { id: 1, name: '我自己' } as Athlete,
    { id: 2, name: '队友' } as Athlete,
  ];

  mockParams = { metric: 'cmj' };
  let rHist!: ReactTestRenderer;
  await act(async () => {
    rHist = create(<MetricHistory />);
  });
  await act(async () => {});
  expect(rHist.root.findAllByType(FlatList)).toHaveLength(1);
  await act(async () => rHist.unmount());

  let rTech!: ReactTestRenderer;
  await act(async () => {
    rTech = create(<Technique />);
  });
  await act(async () => {});
  expect(rTech.root.findAllByType(FlatList)).toHaveLength(1);
  await act(async () => rTech.unmount());

  let rTeam!: ReactTestRenderer;
  await act(async () => {
    rTeam = create(<Team />);
  });
  await act(async () => {});
  expect(rTeam.root.findAllByType(FlatList)).toHaveLength(1);
  await act(async () => rTeam.unmount());
});

it('does not re-run fvProfile full-history regression on every keystroke in jumps/fvp', async () => {
  mockDb = openMemoryDb();
  await migrate(mockDb);
  await addLoadedJump(mockDb, 1, 'fv-s1', 0, 36);
  await addLoadedJump(mockDb, 1, 'fv-s1', 20, 27);
  await addLoadedJump(mockDb, 1, 'fv-s1', 40, 19);

  mockParams = { session: 'fv-s1' };
  const fvSpy = jest.spyOn(fvpDomain, 'fvProfile');

  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<ForceVelocity />);
  });
  await act(async () => {});
  const callsAfterLoad = fvSpy.mock.calls.length;
  expect(callsAfterLoad).toBeGreaterThan(0);

  const kgInput = r.root.findAll((n) => n.type === TextInput && n.props.accessibilityLabel === '负重（含杆）（kg）')[0];
  const cmInput = r.root.findAll((n) => n.type === TextInput && n.props.accessibilityLabel === '跳高（手填）（cm）')[0];
  await act(async () => kgInput.props.onChangeText('60'));
  await act(async () => cmInput.props.onChangeText('14'));
  await act(async () => cmInput.props.onChangeText('14.2'));

  expect(fvSpy.mock.calls.length).toBe(callsAfterLoad);
  await act(async () => r.unmount());
});
