import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import Svg, { Defs, Line, LinearGradient, Path, Rect, Stop } from 'react-native-svg';

import { openDunkTest } from '@/components/dunkTests';
import { Icon } from '@/components/Icon';
import { CountUp, ease, PressScale, useReduceMotion } from '@/components/motion';
import { Digits } from '@/components/ui';
import { greeting } from '@/domain/athletes';
import { RIM_CM, reachRuler, type DunkDiagnosis } from '@/domain/dunk';
import { gapHeading, touchSpread } from '@/domain/dunkSummary';
import { reachVanes, type Vane } from '@/domain/vanes';
import { decimal, tr } from '@/i18n';
import { colors, fonts, motion, text } from '@/theme';

/** Height of the hero; with the status bar above it, it stays within the top half of the screen. */
const HEIGHT = 330;
const V_TOP = 8;
const V_SPAN = 312;
/** Distance from the right edge to the pole. */
const POLE = 26;
const VANE_LONG = 168;
const VANE_SHORT = 140;
const IDLE_OPACITY = 0.12;
const SWEPT_OPACITY = 0.06;

const cm = (v: number) => (Number.isInteger(v) ? String(v) : decimal(v, 1));

/**
 * The top of the home screen: a jump-and-reach tester (Vertec) drawn faintly behind the numbers. On opening, the vanes
 * under the athlete's best touch swing aside bottom to top and the marker rises up the pole to the touch: it shows
 * where the touch is, once, then the picture stays still.
 */
export const ReachHero = memo(function ReachHero({
  diagnosis: d,
  standingReach,
  name,
  onSwitchAthlete,
}: {
  diagnosis: DunkDiagnosis;
  standingReach: number | null;
  name: string;
  onSwitchAthlete: () => void;
}) {
  const touch = d.touch.value;
  const layout = useMemo(() => reachVanes(touch, d.line, RIM_CM), [touch, d.line]);
  const ruler = useMemo(() => reachRuler(touch, standingReach, d.line), [touch, standingReach, d.line]);
  const y = (f: number) => V_TOP + f * V_SPAN;
  const markerY = layout.touchY == null ? null : y(layout.touchY);
  const lineY = y(layout.lineY);
  const rimY = layout.rimY >= 0 && layout.rimY <= 1 ? y(layout.rimY) : null;

  const reduce = useReduceMotion();
  const [sweep] = useState(() => new Animated.Value(0));
  const [markerPos] = useState(() => new Animated.Value(HEIGHT));
  const trailScaleY = useMemo(
    () => markerPos.interpolate({ inputRange: [0, HEIGHT], outputRange: [1, 0], extrapolate: 'clamp' }),
    [markerPos],
  );
  const mounted = useRef(false);
  useEffect(() => {
    if (reduce == null) return;
    if (reduce) {
      sweep.setValue(1);
      if (markerY != null) markerPos.setValue(markerY);
      mounted.current = true;
      return;
    }
    const targetY = markerY ?? HEIGHT;
    if (!mounted.current) {
      mounted.current = true;
      const intro = Animated.parallel([
        Animated.timing(sweep, { toValue: 1, duration: motion.count, easing: ease, useNativeDriver: true }),
        Animated.sequence([Animated.delay(motion.stagger * 2), Animated.timing(markerPos, { toValue: targetY, duration: motion.count, easing: ease, useNativeDriver: true })]),
      ]);
      intro.start();
      return () => intro.stop();
    }
    // Interruptible update when re-measuring or switching athletes.
    const move = Animated.timing(markerPos, { toValue: targetY, duration: motion.chart, easing: ease, useNativeDriver: true });
    move.start();
    return () => move.stop();
  }, [reduce, sweep, markerPos, markerY]);

  const swept = useMemo(() => layout.vanes.filter((v) => v.state === 'swept').length, [layout.vanes]);
  const known = d.gapCm != null;
  const touchLabel = d.touch.source === 'approach' ? tr('助跑摸高') : tr('原地估算');

  return (
    <View style={styles.hero}>
      <View
        style={StyleSheet.absoluteFill}
        accessible
        accessibilityRole="image"
        accessibilityLabel={known ? tr('摸高器：{touchLabel} {touch} cm，扣篮线 {line} cm，{p}', { touchLabel, touch: cm(touch!), line: d.line, p: d.gapCm! > 0 ? tr('还差 {gapCm} cm', { gapCm: decimal(d.gapCm!, 1) }) : tr('已过 {gapCm} cm', { gapCm: decimal((-d.gapCm!), 1) }) }) : tr('摸高器：扣篮线 {line} cm，还没有摸高', { line: d.line })}
      >
        {layout.vanes.map((v, i) => (
          <VaneBar key={v.cm} v={v} top={y(v.y) - 2} sweep={sweep} order={layout.vanes.length - 1 - i} swept={swept} />
        ))}
        {/* Fade the vanes out to the left so the numbers sit on clean paper. */}
        <Svg width="100%" height="100%" style={StyleSheet.absoluteFill} pointerEvents="none">
          <Defs>
            <LinearGradient id="fade" x1="0" y1="0" x2="1" y2="0">
              <Stop offset="0.3" stopColor={colors.bg} stopOpacity={1} />
              <Stop offset="0.78" stopColor={colors.bg} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill="url(#fade)" />
        </Svg>
        <View style={styles.pole} />

        <View style={[styles.lineBox, { top: lineY - 1 }]}>
          <Svg width={VANE_LONG} height={2}>
            <Line x1={0} x2={VANE_LONG} y1={1} y2={1} stroke={colors.accent} strokeWidth={2} strokeDasharray="5 4" />
          </Svg>
        </View>
        <Text style={[styles.mark, { top: lineY - 19, color: colors.accent }]}>{tr('扣篮线 {line}', { line: d.line })}</Text>

        {rimY != null && (
          <>
            <View style={[styles.rim, { top: rimY - 2 }]} />
            <View style={[styles.net, { top: rimY + 3 }]}>
              <Svg width={68} height={40} viewBox="0 0 70 46" preserveAspectRatio="none">
                <Path d="M2 0 12 44M24 0 26 44M46 0 40 44M68 0 56 44M6 14h58M10 30h50" stroke={colors.textMuted} strokeWidth={1.4} fill="none" />
              </Svg>
            </View>
            <Text style={[styles.mark, { top: rimY - 20, color: colors.rim }]}>{tr('篮筐 {RIM_CM}', { RIM_CM })}</Text>
          </>
        )}

        {markerY != null && (
          <>
            <Animated.View
              style={[
                styles.trail,
                {
                  top: 0,
                  height: HEIGHT,
                  transform: [{ scaleY: trailScaleY }],
                },
              ]}
            />
            <Animated.View style={[styles.marker, { top: -7, transform: [{ translateY: markerPos }] }]} />
          </>
        )}
      </View>

      <View style={styles.column}>
        <PressScale scale={0.97} accessibilityLabel={tr('切换测试对象')} hitSlop={8} onPress={onSwitchAthlete} style={styles.greeting}>
          <Text style={[text.muted, styles.greetingText]} numberOfLines={1}>{greeting(name)}</Text>
          <Icon name="chevronDown" size={12} color={colors.textMuted} />
        </PressScale>
        <Text style={text.title}>{tr('今天练什么？')}</Text>

        {known ? (
          <>
            <Text style={[text.muted, styles.gapLabel]}>{gapHeading(d).label}</Text>
            <View style={styles.gapRow}>
              <CountUp
                value={d.gapCm!}
                from={d.gapCm!}
                format={(v) => (v > 0 ? decimal(v, 1) : `+${decimal(-v, 1)}`)}
                style={styles.gap}
              />
              <Text style={styles.gapUnit}>cm</Text>
            </View>
            <View
              style={styles.touchRow}
              accessible
              accessibilityRole="progressbar"
              accessibilityLabel={tr('离扣篮线的进度')}
              accessibilityValue={ruler ? { min: 0, max: 100, now: Math.round(ruler.progress * 100) } : undefined}
            >
              <Text style={text.muted}>{touchLabel}</Text>
              <CountUp
                value={touch!}
                from={standingReach ?? Math.round(touch! - 60)}
                // Every frame in the final value's precision (318.5 rolls through 280.0, not 280), in fixed-width slots.
                format={(v) => decimal(v, Number.isInteger(touch) ? 0 : 1)}
                render={(s) => <Digits style={styles.touch}>{s}</Digits>}
              />
              <Text style={text.muted}>cm</Text>
            </View>
            {touchSpread(d) && <Text style={text.caption}>{touchSpread(d)}</Text>}
            {gapHeading(d).hint && <Text style={styles.hint}>{gapHeading(d).hint}</Text>}
          </>
        ) : (
          <>
            <Text style={[text.muted, styles.gapLabel]}>{tr('扣篮线 {line} cm', { line: d.line })}</Text>
            <Text style={styles.unknown}>{tr('还不知道离扣篮多远')}</Text>
            <Text style={styles.hint}>{tr('测一次助跑摸高，或者在「我的」填站立摸高、再测一次 CMJ。')}</Text>
          </>
        )}
        {!d.missing.includes('approach') && (
          <PressScale scale={0.97} accessibilityLabel={tr('测助跑摸高')} hitSlop={8} onPress={() => openDunkTest('approach')} style={styles.retest}>
            <Text style={styles.retestText}>{tr('再测助跑摸高')}</Text>
            <Icon name="chevronRight" size={14} color={colors.accent} />
          </PressScale>
        )}
      </View>
    </View>
  );
});

const VaneBar = memo(function VaneBar({ v, top, sweep, order, swept }: { v: Vane; top: number; sweep: Animated.Value; order: number; swept: number }) {
  const width = v.major ? VANE_LONG : VANE_SHORT;
  const animStyle = useMemo(() => {
    if (v.state !== 'swept') return null;
    // Bottom vanes swing first, as a hand sweeping up the pole would push them.
    const start = swept > 1 ? (order / (swept - 1)) * 0.6 : 0;
    const t = sweep.interpolate({ inputRange: [0, start, start + 0.4, 1], outputRange: [0, 0, 1, 1], extrapolate: 'clamp' });
    return {
      opacity: t.interpolate({ inputRange: [0, 1], outputRange: [IDLE_OPACITY, SWEPT_OPACITY] }),
      transform: [{ perspective: 300 }, { rotateY: t.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '-72deg'] }) }],
    };
  }, [v.state, sweep, order, swept]);
  if (v.state !== 'swept' || !animStyle) {
    return <Animated.View style={[styles.vane, { top, width, backgroundColor: v.state === 'gap' ? colors.accent : colors.vane, opacity: v.state === 'gap' ? 1 : IDLE_OPACITY }]} />;
  }
  return <Animated.View style={[styles.vane, { top, width, backgroundColor: colors.vane }, animStyle]} />;
});

const styles = StyleSheet.create({
  hero: { height: HEIGHT, marginHorizontal: -20 },
  vane: { position: 'absolute', right: POLE + 6, height: 3.5, borderTopLeftRadius: 2, borderBottomLeftRadius: 2, transformOrigin: 'right' },
  pole: { position: 'absolute', right: POLE, top: 0, bottom: 4, width: 6, borderRadius: 3, backgroundColor: colors.pole },
  lineBox: { position: 'absolute', right: POLE + 6, width: VANE_LONG, height: 2 },
  mark: { position: 'absolute', right: POLE + 12, fontFamily: fonts.numeric, fontSize: 14 },
  rim: { position: 'absolute', right: POLE + 6, width: 122, height: 5, borderTopLeftRadius: 3, borderBottomLeftRadius: 3, backgroundColor: colors.rim },
  net: { position: 'absolute', right: POLE + 36, transformOrigin: 'top' },
  trail: { position: 'absolute', right: POLE + 1, width: 4, borderRadius: 2, backgroundColor: colors.accent, opacity: 0.3, transformOrigin: 'bottom' },
  marker: { position: 'absolute', right: POLE - 4, width: 14, height: 14, borderRadius: 7, backgroundColor: colors.accent, borderWidth: 3, borderColor: colors.bg },
  column: { position: 'absolute', left: 20, top: 0, width: 210 },
  greeting: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', maxWidth: '100%', minHeight: 24 },
  greetingText: { flexShrink: 1 },
  gapLabel: { marginTop: 18 },
  gapRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  gap: { color: colors.accent, fontFamily: fonts.numericBold, fontSize: 104, lineHeight: 108, fontVariant: ['tabular-nums'] },
  gapUnit: { color: colors.accent, fontFamily: fonts.numeric, fontSize: 24 },
  touchRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  touch: { color: colors.text, fontFamily: fonts.numericBold, fontSize: 32 },
  unknown: { color: colors.text, fontSize: 22, fontWeight: '800', marginTop: 6 },
  hint: { color: colors.textMuted, fontSize: 13, lineHeight: 19, marginTop: 6 },
  retest: { flexDirection: 'row', alignItems: 'center', gap: 2, alignSelf: 'flex-start', minHeight: 44 },
  retestText: { color: colors.accent, fontSize: 14, fontWeight: '700' },
});
