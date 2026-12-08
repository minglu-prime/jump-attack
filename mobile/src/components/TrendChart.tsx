import { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Circle, Line, Polyline } from 'react-native-svg';

import { ChartMask, Swap, tick } from '@/components/motion';
import { tr } from '@/i18n';
import { colors, fonts } from '@/theme';

type Point = { label: string; value: number; display: string };

const PAD_X = 24;
const PAD_TOP = 34;
const PAD_BOTTOM = 36;

/** Line chart of a metric across sessions, styled after the history detail screen in the design. `target` adds a dashed goal line. */
export function TrendChart({
  points,
  color = colors.accent,
  height = 200,
  showLabels = true,
  target,
}: {
  points: Point[];
  color?: string;
  height?: number;
  showLabels?: boolean;
  target?: { value: number; label: string };
}) {
  const [width, setWidth] = useState(0);
  const [picked, setPicked] = useState<number | null>(null);
  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const next = e.nativeEvent.layout.width;
    setWidth((cur) => (cur === next ? cur : next));
  }, []);
  const active = picked != null && picked < points.length ? picked : null;
  const targetValue = target?.value;

  const chart = useMemo(() => {
    if (width <= 0 || points.length === 0) return null;
    let min = points[0].value;
    let max = points[0].value;
    for (let i = 1; i < points.length; i++) {
      const v = points[i].value;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (targetValue != null) {
      if (targetValue < min) min = targetValue;
      if (targetValue > max) max = targetValue;
    }
    const span = max - min || 1;
    const top = showLabels ? PAD_TOP : 8;
    const bottom = showLabels ? PAD_BOTTOM : 8;
    const innerH = height - top - bottom;
    const n = points.length;
    const innerW = width - 2 * PAD_X;
    const coords = new Array<{ x: number; y: number }>(n);
    const polyParts = new Array<string>(n);
    for (let i = 0; i < n; i++) {
      const x = n === 1 ? width / 2 : PAD_X + (i * innerW) / (n - 1);
      const y = top + (1 - (points[i].value - min) / span) * innerH;
      coords[i] = { x, y };
      polyParts[i] = `${x},${y}`;
    }
    const targetY = targetValue != null ? top + (1 - (targetValue - min) / span) * innerH : 0;
    // Too many labels collide; show at most ~8 evenly spaced.
    const every = Math.max(1, Math.ceil(n / 8));
    return { top, innerH, coords, polylinePoints: polyParts.join(' '), targetY, every };
  }, [points, targetValue, width, height, showLabels]);

  const pickedPoint = active != null ? points[active] : null;
  const readout = pickedPoint ? [pickedPoint.label, pickedPoint.display].filter(Boolean).join(' · ') : null;

  return (
    <View style={[styles.box, { height }]} onLayout={onLayout} accessibilityRole="image" accessibilityLabel={tr('趋势图，共 {length} 次', { length: points.length })}>
      {chart && (
        <>
          <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
            {showLabels && (
              <>
                <Line x1={0} x2={width} y1={chart.top} y2={chart.top} stroke={colors.border} strokeDasharray="4 4" />
                <Line x1={0} x2={width} y1={chart.top + chart.innerH} y2={chart.top + chart.innerH} stroke={colors.border} strokeDasharray="4 4" />
              </>
            )}
            {target && <Line x1={0} x2={width} y1={chart.targetY} y2={chart.targetY} stroke={colors.textSoft} strokeDasharray="6 5" strokeWidth={1.5} />}
            {chart.coords.length > 1 && (
              <Polyline points={chart.polylinePoints} fill="none" stroke={color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
            )}
            {active != null && <Circle cx={chart.coords[active].x} cy={chart.coords[active].y} r={9} fill={color} fillOpacity={0.18} />}
            {showLabels
              ? chart.coords.map((c, i) => (
                  <Circle
                    key={i}
                    cx={c.x}
                    cy={c.y}
                    r={i === active ? 5.5 : 4}
                    fill={i === active ? color : colors.bg}
                    stroke={color}
                    strokeWidth={2}
                  />
                ))
              : chart.coords.length > 0 && (
                  <Circle
                    cx={chart.coords[chart.coords.length - 1].x}
                    cy={chart.coords[chart.coords.length - 1].y}
                    r={active === chart.coords.length - 1 ? 5.5 : 4.5}
                    fill={color}
                    stroke={color}
                    strokeWidth={2}
                  />
                )}
          </Svg>
          <ChartMask color={colors.surface} active />
          {showLabels &&
            chart.coords.map((c, i) =>
              i % chart.every === 0 || i === chart.coords.length - 1 ? (
                <View key={i} pointerEvents="none">
                  <Text style={[styles.value, { left: c.x - 24, top: c.y - 24 }]}>{points[i].display}</Text>
                  <Text style={[styles.date, { left: c.x - 24, top: height - 26 }]}>{points[i].label}</Text>
                </View>
              ) : null,
            )}
          {showLabels &&
            chart.coords.map((c, i) => {
              const pt = points[i];
              const label = [pt.label, pt.display].filter(Boolean).join(' · ');
              return (
                <Pressable
                  key={`hit-${i}`}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: active === i }}
                  onPress={() => {
                    tick();
                    setPicked((cur) => (cur === i ? null : i));
                  }}
                  style={[styles.hit, { left: c.x - 16, top: c.y - 16 }]}
                />
              );
            })}
          {readout && (
            <Swap id={readout} style={styles.readout}>
              <Text style={[styles.readoutText, { color }]}>{readout}</Text>
            </Swap>
          )}
          {target && <Text style={[styles.target, { top: chart.targetY - 18 }]}>{target.label}</Text>}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { backgroundColor: colors.surface, borderRadius: 18, overflow: 'hidden' },
  value: { position: 'absolute', width: 48, textAlign: 'center', fontFamily: fonts.numeric, fontSize: 13, color: colors.textSoft, fontVariant: ['tabular-nums'] },
  target: { position: 'absolute', right: 8, fontFamily: fonts.numeric, fontSize: 12, color: colors.textSoft, fontVariant: ['tabular-nums'] },
  date: { position: 'absolute', width: 48, textAlign: 'center', fontFamily: fonts.numeric, fontSize: 12, color: colors.textMuted, fontVariant: ['tabular-nums'] },
  hit: { position: 'absolute', width: 32, height: 32, borderRadius: 16 },
  readout: { position: 'absolute', left: 10, top: 6, backgroundColor: colors.bg, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 2 },
  readoutText: { fontFamily: fonts.numeric, fontSize: 13, fontVariant: ['tabular-nums'] },
});
