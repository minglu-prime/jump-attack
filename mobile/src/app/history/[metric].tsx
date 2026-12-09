import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useMemo } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';

import { FadeIn, PressScale } from '@/components/motion';
import { TrendChart } from '@/components/TrendChart';
import { Empty, LoadFailed, Loading } from '@/components/ui';
import { listMetricResults, listSessionValues, sessionTimings, type SessionResult } from '@/db/repo';
import { fastestSetLoads, listVbtSets } from '@/db/vbt';
import { judgeChange, onPoorDay, trendBaseline } from '@/domain/assess';
import type { ISODate } from '@/domain/dates';
import { dunkLine } from '@/domain/dunk';
import { APPROACH_TOUCH, changeTone, formatValue, getMetric, metricColor, resultNote } from '@/domain/metrics';
import { previousSameTiming, TIMING_NOTE, type Timing } from '@/domain/timing';
import { decimal, tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { useSyncEpoch } from '@/state/sync';
import { loadPoorDaysOf } from '@/state/training';
import { useAsyncLoad } from '@/state/useAsyncLoad';
import { colors, fonts } from '@/theme';

function shortDate(iso: string) {
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fullDate(iso: string) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${shortDate(iso)}`;
}

type LoadedMetric = {
  results: SessionResult[];
  poor: Set<ISODate>;
  attempts: Record<string, number[]>;
  loads: Record<string, number>;
  timings: Record<string, Timing>;
};

type TimedResult = SessionResult & { timing: Timing };
type RowItem = { r: TimedResult; prev: TimedResult | null | undefined };

export default function MetricHistory() {
  const { metric } = useLocalSearchParams<{ metric: string }>();
  const def = getMetric(metric);
  const color = def ? metricColor(def) : colors.accent;
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const syncEpoch = useSyncEpoch();

  const load = useCallback(async (): Promise<LoadedMetric> => {
    const athleteId = current!.id;
    const m = def!;
    // Everything the page shows arrives together, so the chart never draws before what it is read against.
    const [[rows, poorDays], values, setLoadsBy, timed] = await Promise.all([
      listMetricResults(db, athleteId, m).then(async (r) => [r, await loadPoorDaysOf(db, athleteId, m.code, r)] as const),
      m.aggregate === 'mean' ? listSessionValues(db, athleteId, m.code) : Promise.resolve(null),
      m.category === 'vbt' ? listVbtSets(db, athleteId, m.code).then(fastestSetLoads) : Promise.resolve(null),
      m.category === 'speed' ? sessionTimings(db, athleteId, m.code) : Promise.resolve(null),
    ]);
    return {
      results: rows,
      poor: poorDays,
      attempts: values ?? {},
      loads: setLoadsBy ?? {},
      timings: timed ?? {},
    };
  }, [db, current, def]);

  const { data, error, reload } = useAsyncLoad<LoadedMetric>({
    enabled: current != null && def != null,
    scopeKey: current && def ? `${current.id}:${def.code}` : null,
    cacheKey: current && def ? `metricHistory:${current.id}:${def.code}` : null,
    db,
    syncEpoch,
    load,
  });

  const derived = useMemo(() => {
    if (!data || !def) return null;
    const { results, poor, attempts, loads, timings } = data;
    // A load only for sets lifted with one: a tested 1RM is itself the load.
    const timed: TimedResult[] = results.map((r) => ({ ...r, timing: timings[r.session_id] ?? 'video' }));
    const previous = previousSameTiming(timed);
    const mixed = new Set(timed.map((r) => r.timing)).size > 1;
    // A test of several jumps reports the mean of the best three; older single-jump records stay, marked as such.
    const topNote = (r: SessionResult) => (def.aggregate !== 'top3' ? null : r.trials === 1 ? tr('单次') : tr('最好 {p} 跳均值', { p: Math.min(3, r.trials) }));
    const baseNote = (r: SessionResult) => resultNote(def, r.best, attempts[r.session_id]) ?? topNote(r) ?? (loads[r.session_id] ? `@ ${loads[r.session_id]} kg` : null);
    const note = (r: TimedResult) =>
      [baseNote(r), mixed ? TIMING_NOTE[r.timing] : null, onPoorDay(r, poor) ? tr('状态差，不计入趋势') : null].filter(Boolean).join(' · ') || null;

    const latest = timed.at(-1) ?? null;
    // Change, verdict and trend only against results timed the same way as the latest.
    const same = latest ? timed.filter((r) => r.timing === latest.timing) : [];
    const sinceFirst = same.length > 1 ? latest!.best - same[0].best : null;
    const verdict = latest ? judgeChange(trendBaseline(same, latest.session_id, poor).previous, latest.best, def.lowerIsBetter) : null;
    const recentPoints = same.slice(-12).map((r) => ({ label: shortDate(r.started_at), value: r.best, display: formatValue(def, r.best) }));
    const rows: RowItem[] = timed.map((r, i) => ({ r, prev: previous[i] })).reverse();
    return { results, poor, mixed, baseNote, note, latest, sinceFirst, verdict, recentPoints, rows };
  }, [data, def]);

  const tone = useCallback(
    (d: number) => ({ good: colors.good, bad: colors.warn, flat: colors.textMuted })[changeTone(def!, d)],
    [def],
  );

  const renderItem = useCallback(
    ({ item: { r, prev } }: { item: RowItem }) => {
      if (!def || !derived) return null;
      const d = prev ? r.best - prev.best : null;
      const rowNote = derived.note(r);
      return (
        <PressScale
          scale={0.99}
          accessibilityLabel={tr('{started_at} 的记录', { started_at: fullDate(r.started_at) })}
          accessibilityHint={tr('查看每一次，改错或删除')}
          onPress={() => router.push({ pathname: '/measure/result', params: { metric: def.code, session: r.session_id, from: 'history' } })}
          style={styles.tableRow}
        >
          <Text style={styles.dateCell}>{fullDate(r.started_at)}</Text>
          <View style={{ flex: 1 }}>
            <Text style={[styles.valueCell, styles.right]}>
              {formatValue(def, r.best)} {def.unit}
            </Text>
            {rowNote && <Text style={[styles.rowNote, styles.right]}>{rowNote}</Text>}
          </View>
          <Text style={[styles.deltaCell, styles.right, { color: d == null ? colors.textMuted : tone(d) }]}>
            {d == null ? '—' : `${d >= 0 ? '+' : '−'}${decimal(Math.abs(d), def.decimals)}`}
          </Text>
        </PressScale>
      );
    },
    [def, derived, tone],
  );

  if (!def) return <Empty title={tr('找不到这个指标')} />;
  if (error) return <LoadFailed title={tr('历史没加载出来')} error={error} onRetry={reload} />;
  if (!derived) return <Loading />;

  const { results, poor, mixed, baseNote, note, latest, sinceFirst, verdict, recentPoints, rows } = derived;
  // Touch heights are read against the dunk line.
  const line = def.code === APPROACH_TOUCH.code && current ? dunkLine(current.rim_height_cm, current.dunk_clearance_cm) : null;

  const header = (
    <View style={styles.header}>
      <Text style={styles.count}>{tr('{length} 条记录{p}', { length: results.length, p: verdict && verdict.swc > 0 ? tr(' · 最小有意义变化 {swc} {unit}', { swc: decimal(verdict.swc, def.decimals), unit: def.unit }) : '' })}</Text>
      {latest && (
        <>
          <View style={styles.headline}>
            <Text style={[styles.big, { color }]}>{formatValue(def, latest.best)}</Text>
            <Text style={styles.unit}>{def.unit}</Text>
            {sinceFirst != null && (
              <Text style={[styles.change, { color: tone(sinceFirst) }]}>{tr('首次以来 {p}{sinceFirst} {unit}', { p: sinceFirst >= 0 ? '+' : '−', sinceFirst: decimal(Math.abs(sinceFirst), def.decimals), unit: def.unit })}</Text>
            )}
          </View>
          {mixed ? (
            <Text style={styles.note}>
              {[baseNote(latest), tr('{TIMING_NOTE}，只和{TIMING_NOTE}的成绩比较', { TIMING_NOTE: TIMING_NOTE[latest.timing] }), onPoorDay(latest, poor) ? tr('状态差，不计入趋势') : null].filter(Boolean).join(' · ')}
            </Text>
          ) : (
            note(latest) && <Text style={styles.note}>{note(latest)}</Text>
          )}
          {line != null && <Text style={styles.note}>{latest.best < line ? tr('离扣篮线 {line} cm 还差 {line2} cm', { line, line2: decimal((line - latest.best), 1) }) : tr('已过扣篮线 {line} cm', { line })}</Text>}

          <TrendChart
            color={color}
            points={recentPoints}
            target={line != null ? { value: line, label: tr('扣篮线 {line}', { line }) } : undefined}
          />

          <View style={[styles.tableRow, styles.tableHead]}>
            <Text style={styles.headCell}>{tr('日期')}</Text>
            <Text style={[styles.headCell, styles.right]}>{tr('成绩')}</Text>
            <Text style={[styles.headCell, styles.right]}>{tr('较上次')}</Text>
          </View>
        </>
      )}
    </View>
  );

  return (
    <FadeIn style={{ flex: 1 }}>
      <Stack.Screen options={{ title: def.name }} />
      <FlatList
        data={rows}
        keyExtractor={(item) => item.r.session_id}
        renderItem={renderItem}
        ListHeaderComponent={header}
        ListEmptyComponent={<Empty title={tr('还没有记录')} />}
        contentContainerStyle={styles.content}
        initialNumToRender={15}
        windowSize={7}
      />
    </FadeIn>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, paddingTop: 4 },
  header: { gap: 16 },
  count: { color: colors.textMuted, fontSize: 12 },
  headline: { flexDirection: 'row', alignItems: 'baseline', gap: 10 },
  big: { fontFamily: fonts.numericBold, fontSize: 56, lineHeight: 60, fontVariant: ['tabular-nums'] },
  unit: { color: colors.textMuted, fontSize: 15 },
  change: { marginLeft: 'auto', fontSize: 12, fontVariant: ['tabular-nums'] },
  note: { color: colors.textSoft, fontSize: 13, marginTop: -4 },
  rowNote: { color: colors.textMuted, fontSize: 11 },
  tableRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, paddingHorizontal: 4, borderBottomWidth: 1, borderBottomColor: colors.divider },
  tableHead: { paddingVertical: 8 },
  headCell: { flex: 1, color: colors.textMuted, fontSize: 12 },
  right: { textAlign: 'right' },
  dateCell: { flex: 1, color: colors.textSoft, fontSize: 13, fontVariant: ['tabular-nums'] },
  valueCell: { flex: 1, color: colors.text, fontFamily: fonts.numeric, fontSize: 18, fontVariant: ['tabular-nums'] },
  deltaCell: { flex: 1, fontFamily: fonts.numeric, fontSize: 15, fontVariant: ['tabular-nums'] },
});
