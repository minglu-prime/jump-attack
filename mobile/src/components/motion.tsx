import * as Haptics from 'expo-haptics';
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AccessibilityInfo, Animated, Easing, LayoutAnimation, Pressable, StyleSheet, Text, type PressableProps, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';

import { motion } from '@/theme';

/** The one curve every transition eases out on (theme `motion.ease`). */
export const ease = Easing.bezier(...motion.ease);

// Single app-wide subscription to the phone's Reduce Motion setting, shared by `nextLayout` and every
// component via `useSyncExternalStore`. Unknown (null) until the phone answers, and treated as "less motion"
// until then: when in doubt, nothing moves.
let reduceMotionNow: boolean | null = null;
const reduceMotionListeners = new Set<() => void>();
let reduceMotionQueryFn: typeof AccessibilityInfo.isReduceMotionEnabled | undefined;
let reduceMotionSub: { remove?: () => void } | null = null;
let reduceMotionEpoch = 0;

function setReduceMotion(value: boolean | null) {
  if (reduceMotionNow === value) return;
  reduceMotionNow = value;
  for (const listener of reduceMotionListeners) listener();
}

function syncReduceMotionSource() {
  const queryFn = AccessibilityInfo.isReduceMotionEnabled;
  if (reduceMotionSub && queryFn === reduceMotionQueryFn) return;
  reduceMotionSub?.remove?.();
  reduceMotionSub = null;
  reduceMotionQueryFn = queryFn;
  reduceMotionEpoch += 1;
  const epoch = reduceMotionEpoch;
  reduceMotionNow = null;
  queryFn?.()
    ?.then((r) => {
      if (reduceMotionEpoch === epoch) setReduceMotion(r);
    })
    .catch((e) => {
      console.warn('Could not read Reduce Motion setting:', e);
      if (reduceMotionEpoch === epoch) setReduceMotion(false);
    });
  reduceMotionSub =
    AccessibilityInfo.addEventListener?.('reduceMotionChanged', (r) => {
      if (reduceMotionEpoch === epoch) setReduceMotion(r);
    }) ?? { remove: () => {} };
}

syncReduceMotionSource();

function subscribeReduceMotion(listener: () => void) {
  syncReduceMotionSource();
  reduceMotionListeners.add(listener);
  return () => {
    reduceMotionListeners.delete(listener);
  };
}

function getReduceMotionSnapshot(): boolean | null {
  if (AccessibilityInfo.isReduceMotionEnabled !== reduceMotionQueryFn) return null;
  return reduceMotionNow;
}

/** Whether the phone's "Reduce Motion" setting is on; null until known. */
export function useReduceMotion(): boolean | null {
  return useSyncExternalStore(subscribeReduceMotion, getReduceMotionSnapshot, getReduceMotionSnapshot);
}

/**
 * Call right before a state change that moves things around (a panel opening, a row added or removed, a note
 * appearing): the next layout eases to its new place instead of jumping. Nothing moves when the phone asks for
 * less motion. The web has no layout animation, so there it simply jumps.
 */
export function nextLayout() {
  if (reduceMotionNow !== false) return;
  LayoutAnimation.configureNext({
    duration: motion.layout,
    create: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
    update: { type: LayoutAnimation.Types.easeInEaseOut },
    delete: { type: LayoutAnimation.Types.easeInEaseOut, property: LayoutAnimation.Properties.opacity },
  });
}

/** A light tap on the Taptic Engine. Never blocks the action it accompanies: test mocks and the web have no engine. */
export function tick() {
  try {
    Haptics.selectionAsync?.()?.catch(() => {});
  } catch {
    // no haptics here
  }
}

/** A light or medium physical thud for commits (checking a set, hitting the rim). Same guarantees as {@link tick}. */
export function impact(level: 'light' | 'medium' = 'light') {
  try {
    const style = level === 'medium' ? Haptics.ImpactFeedbackStyle?.Medium : Haptics.ImpactFeedbackStyle?.Light;
    Haptics.impactAsync?.(style)?.catch(() => {});
  } catch {
    // no haptics here
  }
}

/** A warning buzz when a guard rail trips (e.g. VBT velocity drop stop). Same guarantees as {@link tick}. */
export function warn() {
  try {
    Haptics.notificationAsync?.(Haptics.NotificationFeedbackType?.Warning)?.catch(() => {});
  } catch {
    // no haptics here
  }
}

/** A success buzz for a moment worth celebrating (a new record, a made dunk, a finished workout). Same guarantees as {@link tick}. */
export function cheer() {
  try {
    Haptics.notificationAsync?.(Haptics.NotificationFeedbackType?.Success)?.catch(() => {});
  } catch {
    // no haptics here
  }
}

/**
 * Fades and slides its children up into place; `index` staggers siblings so a list arrives top to bottom (only the
 * first few: the rest arrive with them). For content arriving: a section of a page, a result, a note.
 */
export function Rise({ children, index = 0, style }: { children: ReactNode; index?: number; style?: StyleProp<ViewStyle> }) {
  const reduce = useReduceMotion();
  const [p] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (reduce == null) return;
    if (reduce) {
      p.setValue(1);
      return;
    }
    const a = Animated.timing(p, { toValue: 1, duration: motion.enter, delay: Math.min(index, motion.staggerMax) * motion.stagger, easing: ease, useNativeDriver: true });
    a.start();
    return () => a.stop();
  }, [p, reduce, index]);
  const translateY = p.interpolate({ inputRange: [0, 1], outputRange: [motion.rise, 0] });
  return <Animated.View style={[style, { opacity: p, transform: [{ translateY }] }]}>{children}</Animated.View>;
}

/**
 * Fades its children in where they stand: one state replacing another in place (loading → content, a label → a
 * spinner, an error → the retry's result). Give it a `key` that changes with the state, so each new state fades in.
 * With `pop`, it also grows from just under full size: for a tick or a badge confirming something just happened.
 * With `delay`, it stays invisible that long first (with less motion asked for, it then appears without a fade).
 */
export function FadeIn({ children, pop, delay = 0, offset = 0, style }: { children: ReactNode; pop?: boolean; delay?: number; offset?: number; style?: StyleProp<ViewStyle> }) {
  const reduce = useReduceMotion();
  const [p] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (reduce == null) return;
    if (reduce && !delay) {
      p.setValue(1);
      return;
    }
    const a = Animated.timing(p, { toValue: 1, duration: reduce ? 0 : motion.swap, delay, easing: ease, useNativeDriver: true });
    a.start();
    return () => a.stop();
  }, [p, reduce, delay]);
  const scale = pop ? p.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) : 1;
  const translateY = offset && reduce === false ? p.interpolate({ inputRange: [0, 1], outputRange: [offset, 0] }) : 0;
  return <Animated.View style={[style, { opacity: p, transform: [{ translateY }, { scale }] }]}>{children}</Animated.View>;
}

/**
 * Shows its children as they are, and fades (with `pop`, also grows) them in each time `id` changes after the first
 * render: a label giving way to a spinner, an empty box to a tick, a spinner to the page. Nothing moves on first show.
 */
export function Swap({ id, children, pop, style }: { id: string | number | boolean; children: ReactNode; pop?: boolean; style?: StyleProp<ViewStyle> }) {
  const reduce = useReduceMotion();
  const [p] = useState(() => new Animated.Value(1));
  const first = useRef(id);
  useEffect(() => {
    if (first.current === id) return;
    first.current = id;
    if (reduce !== false) return;
    p.setValue(0);
    const a = Animated.timing(p, { toValue: 1, duration: motion.swap, easing: ease, useNativeDriver: true });
    a.start();
    return () => a.stop();
  }, [p, reduce, id]);
  const scale = pop ? p.interpolate({ inputRange: [0, 1], outputRange: [0.85, 1] }) : 1;
  return <Animated.View style={[style, { opacity: p, transform: [{ scale }] }]}>{children}</Animated.View>;
}

/** Turns its child (a chevron) by `turned` degrees while `open`, in step with the panel it opens. */
export function Turn({ children, open, turned = 180 }: { children: ReactNode; open: boolean; turned?: number }) {
  const reduce = useReduceMotion();
  const [p] = useState(() => new Animated.Value(open ? 1 : 0));
  useEffect(() => {
    if (reduce) {
      p.setValue(open ? 1 : 0);
      return;
    }
    const a = Animated.timing(p, { toValue: open ? 1 : 0, duration: motion.layout, easing: ease, useNativeDriver: true });
    a.start();
    return () => a.stop();
  }, [p, reduce, open]);
  const rotate = p.interpolate({ inputRange: [0, 1], outputRange: ['0deg', `${turned}deg`] });
  return <Animated.View style={{ transform: [{ rotate }] }}>{children}</Animated.View>;
}

type PressScaleProps = Omit<PressableProps, 'style' | 'children'> & {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  haptic?: boolean;
  /** Custom haptic called on press instead of the default light tick. */
  onHaptic?: () => void;
  /** Target scale while pressed; defaults to `motion.pressScale`. */
  scale?: number;
};

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/**
 * Shared spring press-scale state for custom pressables (checkboxes, score cells) that need a single `Pressable` node
 * in the accessibility tree while still scaling on press-in and dimming under Reduce Motion.
 */
export function usePressScale(scale = motion.pressScale) {
  const reduce = useReduceMotion();
  const [s] = useState(() => new Animated.Value(1));
  const [dim, setDim] = useState(false);
  useEffect(() => {
    if (reduce === false) return;
    s.stopAnimation();
    s.setValue(1);
  }, [reduce, s]);
  const to = (v: number) => {
    if (reduce !== false) {
      setDim(v !== 1);
      return;
    }
    Animated.spring(s, { toValue: v, useNativeDriver: true, ...motion.press }).start();
  };
  return {
    style: [{ transform: [{ scale: s }] }, dim && { opacity: 0.8 }] as StyleProp<ViewStyle>,
    onPressIn: () => to(scale),
    onPressOut: () => to(1),
  };
}

/**
 * A button that gives under the thumb (scales down a touch) and ticks, so every tap feels answered. Each press picks
 * up from wherever the last one left off, so quick taps never queue. With less motion asked for, it dims instead.
 */
export function PressScale({ children, style, haptic = true, onHaptic, scale = motion.pressScale, onPress, onPressIn, onPressOut, ...rest }: PressScaleProps) {
  const press = usePressScale(scale);
  return (
    <AnimatedPressable
      accessibilityRole="button"
      pressRetentionOffset={12}
      onPressIn={(e) => {
        press.onPressIn();
        onPressIn?.(e);
      }}
      onPressOut={(e) => {
        press.onPressOut();
        onPressOut?.(e);
      }}
      onPress={(e) => {
        if (haptic) (onHaptic ?? tick)();
        onPress?.(e);
      }}
      style={[style, press.style]}
      {...rest}
    >
      {children}
    </AnimatedPressable>
  );
}

/**
 * A compositor-only curtain anchored to the right edge that shrinks from `scaleX: 1` to `0`, revealing an SVG chart
 * left-to-right without touching non-native SVG attributes. Renders nothing when Reduce Motion is enabled.
 */
export function ChartMask({ color, active }: { color: string; active: boolean }) {
  const reduce = useReduceMotion();
  const [cover] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (!active || reduce !== false) return;
    cover.setValue(1);
    const a = Animated.timing(cover, { toValue: 0, duration: motion.chart, easing: ease, useNativeDriver: true });
    a.start();
    return () => a.stop();
  }, [active, cover, reduce]);
  if (!active || reduce !== false) return null;
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: color, transformOrigin: 'right', transform: [{ scaleX: cover }] }]} />;
}

/**
 * A number that rolls to `value` (a scoreboard turning over): from `from` the first time, from whatever it shows when
 * the value changes later. Every frame is written by `format`, so decimals and units never flicker. Shows the value
 * at once when the phone asks for less motion. `render` draws the text (e.g. in fixed-width digit slots).
 */
export function CountUp({
  value,
  from,
  format,
  style,
  render,
}: {
  value: number;
  from: number;
  format: (v: number) => string;
  style?: StyleProp<TextStyle>;
  render?: (text: string) => ReactNode;
}) {
  // Shared app-wide setting: once resolved, new counters start with the right setting on their very first frame.
  const heard = useReduceMotion();
  const reduce = heard;
  const [shown, setShown] = useState<number | null>(null);
  // The number on screen between rolls: where the next roll starts.
  const [settled, setSettled] = useState(from);
  if (heard === true && settled !== value) setSettled(value);
  // Rolling frames keep the final value's precision, so the number never grows a digit and shifts the line.
  const quantize = (x: number) => (Number.isInteger(value) ? Math.round(x) : Math.round(x * 10) / 10);
  const last = useRef(from);
  const lastRounded = useRef<number | null>(null);
  useEffect(() => {
    if (reduce !== false) {
      // Shown at once; a later roll (motion back on) starts from here, not from a stale start.
      if (heard) last.current = value;
      return;
    }
    if (last.current === value) {
      // Nothing to roll (e.g. `from === value`): skip starting a 600 ms JS-driven timer.
      return;
    }
    lastRounded.current = null;
    const v = new Animated.Value(last.current);
    const id = v.addListener(({ value: x }) => {
      last.current = x;
      const q = Number.isInteger(value) ? Math.round(x) : Math.round(x * 10) / 10;
      if (q !== lastRounded.current) {
        lastRounded.current = q;
        setShown(x);
      }
    });
    const a = Animated.timing(v, { toValue: value, duration: motion.count, easing: ease, useNativeDriver: false });
    a.start(({ finished }) => {
      if (!finished) return;
      last.current = value;
      lastRounded.current = null;
      setSettled(value);
      setShown(null);
    });
    return () => {
      a.stop();
      v.removeListener(id);
    };
  }, [reduce, heard, value]);
  const frame = (x: number) => format(quantize(x));
  // Before the first frame of a roll, the number it rolls from; with the setting unknown, the same (nothing jumps back).
  const text = reduce === true ? format(value) : shown != null ? frame(shown) : settled === value ? format(value) : frame(settled);
  return render ? render(text) : <Text style={style}>{text}</Text>;
}
