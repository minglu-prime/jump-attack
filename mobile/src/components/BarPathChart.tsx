import { useCallback, useMemo, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import Svg, { Line, Polyline, Rect, Text as SvgText } from 'react-native-svg';

import type { PathPoint, Rep } from '@/domain/barPath';
import { tr } from '@/i18n';
import { colors, fonts } from '@/theme';

const PAD = 8;

/** Bar height over time, with each detected concentric phase shaded and numbered; left-out reps are dimmed. */
export function BarPathChart({ path, reps, included, color, height = 150 }: { path: PathPoint[]; reps: Rep[]; included: boolean[]; color: string; height?: number }) {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((e: LayoutChangeEvent) => {
    const next = e.nativeEvent.layout.width;
    setWidth((cur) => (cur === next ? cur : next));
  }, []);

  const geometry = useMemo(() => {
    if (width <= 0 || path.length < 2) return null;
    const t0 = path[0].t;
    const dt = path[path.length - 1].t - t0 || 1;
    let lo = path[0].h;
    let hi = path[0].h;
    for (let i = 1; i < path.length; i++) {
      const h = path[i].h;
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
    const dh = hi - lo || 1;
    const innerW = width - 2 * PAD;
    const innerH = height - 2 * PAD;
    const x = (t: number) => PAD + ((t - t0) / dt) * innerW;
    const y = (h: number) => PAD + (1 - (h - lo) / dh) * innerH;
    // Thin the line to about one point per pixel without spreading or copying the full array.
    const every = Math.max(1, Math.floor(path.length / Math.max(1, width)));
    const parts: string[] = [];
    for (let i = 0; i < path.length; i += every) {
      const p = path[i];
      parts.push(`${x(p.t).toFixed(1)},${y(p.h).toFixed(1)}`);
    }
    return { x, yLo: y(lo), line: parts.join(' ') };
  }, [path, width, height]);

  const repBoxes = useMemo(() => {
    if (!geometry) return [];
    const { x } = geometry;
    return reps.map((r) => {
      const rx = x(r.start);
      const rxEnd = x(r.end);
      return { x: rx, width: Math.max(2, rxEnd - rx), cx: (rx + rxEnd) / 2 };
    });
  }, [reps, geometry]);

  if (path.length < 2) return null;

  return (
    <View style={{ height }} onLayout={onLayout} accessibilityRole="image" accessibilityLabel={tr('杠铃高度曲线，找到 {length} 次', { length: reps.length })}>
      {geometry && (
        <Svg width={width} height={height} style={StyleSheet.absoluteFill}>
          {repBoxes.map((box, i) => (
            <Rect key={i} x={box.x} y={PAD} width={box.width} height={height - 2 * PAD} rx={4} fill={color} opacity={included[i] ? 0.18 : 0.06} />
          ))}
          <Line x1={PAD} x2={width - PAD} y1={geometry.yLo} y2={geometry.yLo} stroke={colors.border} strokeDasharray="4 4" />
          <Polyline points={geometry.line} fill="none" stroke={colors.textSoft} strokeWidth={2} strokeLinejoin="round" />
          {repBoxes.map((box, i) => (
            <SvgText key={i} x={box.cx} y={PAD + 14} fill={included[i] ? color : colors.textFaint} fontSize={13} fontFamily={fonts.numericBold} textAnchor="middle">
              {i + 1}
            </SvgText>
          ))}
        </Svg>
      )}
    </View>
  );
}
