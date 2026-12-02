import * as Haptics from 'expo-haptics';
import { useKeepAwake } from 'expo-keep-awake';
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { AccessibilityInfo, Alert, Animated, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/Icon';
import { cheer, ease, FadeIn, impact, nextLayout, PressScale, Swap, tick, usePressScale, useReduceMotion, warn } from '@/components/motion';
import { ScoreScale } from '@/components/ScoreScale';
import { AdjustmentNote } from '@/components/training';
import { Button, Card, Empty, LoadFailed, Loading } from '@/components/ui';
import { listPain, listTestJumps, setPain } from '@/db/pain';
import { applyExerciseSwap, finishWorkout, getWorkout, lastLoads, lastPerformed, listSets, logSet, setSessionLoad, unlogSet, type LastPerformance, type Workout } from '@/db/training';
import { addVbtSet, listVbtSets } from '@/db/vbt';
import { shortDate, toISODate } from '@/domain/dates';
import { demoFor } from '@/domain/demos';
import { parseNumber } from '@/domain/entry';
import { adjustmentBadge, BACKUPS, canSwap, formatClock, lastPrefill, loadFamily, originCode, restRemaining, restSeconds, UNDO_MS, withSwaps } from '@/domain/floor';
import { sessionLoad, workoutMinutes } from '@/domain/load';
import { jumpVolumeNote, kneeStatus, PAIN_HINT, PAIN_LIMIT } from '@/domain/pain';
import { formatPrescription, formatRpe, isLoaded, personalNote, planDay, setProblem, summarizeWorkout, type LoggedSet, type PersonalNumbers, type Prescription } from '@/domain/plan';
import { allowanceText, checkSet, setTarget, STATE_LABEL, usualWarmupLoad, type DayReading } from '@/domain/target';
import { LOAD_FROM_VBT } from '@/domain/vbt';
import { decimal, tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { beginWorkout, loadDay, loadPersonalNumbers, loadSuggestions, loadTraining, sessionFor, type Day, type LoadSuggestion, type TrainingData } from '@/state/training';
import { colors, fonts, radius, text } from '@/theme';

type Loaded =
  | {
      data: TrainingData;
      workout: Workout;
      sets: LoggedSet[];
      loads: Record<string, number>;
      /** Latest reps and weight per exercise, including sets logged with no weight. */
      performed: Record<string, LastPerformance>;
      suggested: Record<string, LoadSuggestion>;
      day: Day & DayReading;
      /** Usual warm-up load per VBT lift. */
      warmupKg: Record<string, number | null>;
      personal: PersonalNumbers;
      knee: ReturnType<typeof kneeStatus>;
      /** The worst knee pain during this day's training, once given. */
      pain: number | null;
      /** Jump-test attempts the same day, which count towards the day's jumps. */
      testJumps: number;
    }
  | 'none';

export default function WorkoutScreen() {
  const { date } = useLocalSearchParams<{ date: string }>();
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const reduce = useReduceMotion();
  const [undo, setUndo] = useState<LoggedSet | null>(null);
  const [rest, setRest] = useState<{ id: number; seconds: number } | null>(null);
  const restSeq = useRef(0);
  const startRest = useCallback((p: Pick<Prescription, 'code' | 'kind'>) => {
    restSeq.current += 1;
    setRest({ id: restSeq.current, seconds: restSeconds(p) });
  }, []);
  const closeRest = useCallback(() => setRest(null), []);
  // The bar leaves on its own. Deleting another set replaces it and starts the five seconds again.
  useEffect(() => {
    if (!undo) return;
    const id = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(id);
  }, [undo]);

  const reload = useCallback(async () => {
    if (!current) return;
    const data = await loadTraining(db, current.id);
    // The training tab normally starts the workout; starting here too covers opening it directly.
    const workout = data && ((await getWorkout(db, data.plan.id, date)) ?? (await beginWorkout(db, data, date)));
    if (!data || !workout) return setLoaded('none');
    const planned = planDay(data.template, data.plan, date);
    const painEntries = await listPain(db, current.id);
    const knee = kneeStatus(painEntries, date);
    const swapped = planned ? withSwaps(sessionFor(planned, workout, null, knee?.light).session.items, workout.swaps) : [];
    // Smith squats use the back squat's 1RM. The displayed code stays on the card.
    const items = swapped.map((p) => (loadFamily(p.code) === p.code ? p : { ...p, code: loadFamily(p.code) }));
    const day = await loadDay(db, data.plan, date, workout);
    const lifts = [...new Set(items.map((p) => LOAD_FROM_VBT[p.code]).filter((l): l is string => l != null))];
    const [sets, loads, performed, suggested, warmups, personal, testJumps] = await Promise.all([
      listSets(db, workout.id),
      lastLoads(db, current.id),
      lastPerformed(db, current.id),
      loadSuggestions(db, current.id, items, date, day),
      Promise.all(lifts.map(async (l) => [l, usualWarmupLoad(await listVbtSets(db, current.id, l), date)] as const)),
      loadPersonalNumbers(db, current.id, date),
      listTestJumps(db, current.id, date),
    ]);
    const pain = painEntries.find((e) => e.date === date && e.kind === 'session')?.score ?? null;
    setLoaded({ data, workout, sets, loads, performed, suggested, day, warmupKg: Object.fromEntries(warmups), personal, knee, pain, testJumps });
  }, [db, current, date]);

  const open = useCallback(() => {
    reload().then(
      () => setError(null),
      (e) => setError(String(e)),
    );
  }, [reload]);
  useFocusEffect(open);

  if (error) {
    return (
      <SafeAreaView style={styles.screen}>
        <LoadFailed title={tr('训练没加载出来')} error={error} onRetry={open} />
      </SafeAreaView>
    );
  }
  if (loaded === null) {
    return (
      <SafeAreaView style={styles.screen}>
        <Loading />
      </SafeAreaView>
    );
  }
  const planned = loaded !== 'none' && planDay(loaded.data.template, loaded.data.plan, date);
  if (loaded === 'none' || !planned) {
    return (
      <SafeAreaView style={styles.screen}>
        <Empty title={tr('这天没有安排训练')} hint={tr('回到训练页看看计划')} />
      </SafeAreaView>
    );
  }

  const { workout, sets, loads, performed, suggested, day, warmupKg, personal, knee, pain, testJumps } = loaded;
  // A session made up (or logged) on a later day than planned.
  const startedOn = toISODate(new Date(workout.startedAt));
  const plannedSession = sessionFor(planned, workout, null, knee?.light);
  const session = { ...plannedSession.session, items: withSwaps(plannedSession.session.items, workout.swaps) };
  const adjustments = plannedSession.adjustments;
  const summary = summarizeWorkout(session, sets);
  const volume = jumpVolumeNote(summary.jumps + testJumps);
  const done = workout.finishedAt != null;
  const logged = (code: string, n: number) => sets.find((s) => s.exercise_code === code && s.set_no === n);
  const allowance = allowanceText(day.state, day.block);

  async function toggle(p: Prescription, setNo: number, entry: LoggedSet | null) {
    if (entry) {
      impact('light');
      await logSet(db, workout.id, entry);
      startRest(p);
    } else {
      tick();
      await unlogSet(db, workout.id, p.code, setNo);
    }
    // A stop note may appear or go: the cards below ease to their new place.
    nextLayout();
    await reload();
    // The note below is not a pop-up any more, so a screen reader is told about it.
    const v = entry?.mean_velocity;
    if (v == null) return;
    const others = sets.filter((s) => s.exercise_code === p.code && s.set_no !== setNo && s.mean_velocity != null).map((s) => s.mean_velocity!);
    const check = checkSet(v, suggested[loadFamily(p.code)]?.minV ?? null, others.length ? Math.max(...others) : null);
    if (check.stop) {
      warn();
      AccessibilityInfo.announceForAccessibility([tr('今天到这里为止'), tr('{why}。{name}剩下的组今天不做了，硬练只会积累疲劳。', { why: check.why, name: p.name })].join(' '));
    }
  }

  // Whether the exercise's latest set with a bar speed says to stop; shown on its card instead of a pop-up mid-session.
  function stopWhy(p: Prescription): string | null {
    const timed = sets.filter((s) => s.exercise_code === p.code && s.mean_velocity != null).sort((a, b) => a.set_no - b.set_no);
    const last = timed.at(-1);
    if (!last) return null;
    const others = timed.filter((s) => s !== last).map((s) => s.mean_velocity!);
    return checkSet(last.mean_velocity!, suggested[loadFamily(p.code)]?.minV ?? null, others.length ? Math.max(...others) : null).why;
  }

  async function duplicate(p: Prescription, entry: LoggedSet) {
    const maxNo = Math.max(p.sets, ...sets.filter((s) => s.exercise_code === p.code).map((s) => s.set_no));
    await logSet(db, workout.id, {
      exercise_code: p.code,
      set_no: maxNo + 1,
      reps: entry.reps,
      load_kg: entry.load_kg,
      rpe: entry.rpe,
      mean_velocity: entry.mean_velocity ?? null,
    });
    Haptics.selectionAsync();
    startRest(p);
    nextLayout();
    await reload();
  }

  async function removeSet(entry: LoggedSet) {
    await unlogSet(db, workout.id, entry.exercise_code, entry.set_no);
    setUndo(entry);
    Haptics.selectionAsync();
    nextLayout();
    await reload();
  }

  async function restore() {
    if (!undo) return;
    const set = undo;
    setUndo(null);
    await logSet(db, workout.id, set);
    Haptics.selectionAsync();
    nextLayout();
    await reload();
  }

  async function swap(p: Prescription) {
    const alt = BACKUPS[p.code];
    if (!alt) return;
    const result = await applyExerciseSwap(db, workout.id, originCode(workout.swaps, p.code), p.code, alt.code);
    if (!result.ok) {
      Alert.alert(result.problem);
      return;
    }
    Haptics.selectionAsync();
    nextLayout();
    await reload();
  }

  async function logWarmup(lift: string, kg: number, v: number) {
    if (!current) return;
    await addVbtSet(db, current.id, `warmup-${workout.id}-${lift}`, lift, { load: kg, v, reps: null, source: 'manual' });
    impact('light');
    await reload();
  }

  async function recordPain(score: number) {
    if (!current) return;
    await setPain(db, current.id, { date, kind: 'session', score });
    await reload();
  }

  async function finish() {
    const go = async () => {
      setFinishing(true);
      try {
        setRest(null);
        setUndo(null);
        await finishWorkout(db, workout.id);
        cheer();
        // The summary opens at the top and the footer turns into 返回: both ease in rather than jump.
        nextLayout();
        await reload();
        // Pressed at the bottom of the page: bring the summary (RPE, minutes, knee) into view instead of leaving it above.
        scroll.current?.scrollTo({ y: 0, animated: reduce === false });
      } catch (e) {
        Alert.alert(tr('没能完成训练'), String(e));
      } finally {
        setFinishing(false);
      }
    };
    if (summary.setsDone < summary.setsPlanned) {
      Alert.alert(tr('结束训练？'), tr('还有 {setsPlanned} 组没打勾，会按已完成的记录。', { setsPlanned: summary.setsPlanned - summary.setsDone }), [
        { text: tr('继续练'), style: 'cancel' },
        { text: tr('结束'), onPress: go },
      ]);
    } else {
      await go();
    }
  }

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <Stack.Screen options={{ title: `${session.code} · ${session.name}` }} />
      <ScrollView ref={scroll} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
        <Text style={text.muted}>
          {shortDate(date)} · {session.focus}
        </Text>
        {startedOn > date && <Text style={styles.suggest}>{tr('{p}补上这节课', { p: startedOn === toISODate(new Date()) ? tr('今天') : shortDate(startedOn) })}</Text>}

        {done && (
          <Card style={{ gap: 10 }}>
            <Text style={[text.section, { color: colors.good }]}>{tr('训练完成')}</Text>
            <View style={styles.stats}>
              <Stat label={tr('完成组数')} value={`${summary.setsDone}/${summary.setsPlanned}`} />
              <Stat label={tr('跳跃次数')} value={String(summary.jumps)} />
              <Stat label={tr('训练量')} value={`${summary.volumeKg}`} unit="kg" />
            </View>
            {workout.adjustments.length === 0 && <Text style={text.caption}>{workout.readiness === 'ready' ? tr('准备度正常，按计划完成。') : tr('没测 CMJ，按原计划完成。')}</Text>}
            {summary.jumps + testJumps > 0 && <Text style={[text.caption, volume.warn && { color: colors.warn }]}>{volume.text}</Text>}
            <SessionLoad
              workout={workout}
              onSave={async (v) => {
                await setSessionLoad(db, workout.id, v);
                await reload();
              }}
            />
            <ScoreScale label={tr('训练中膝盖最疼几分')} value={pain} onPick={recordPain} hint={tr(PAIN_HINT)} warnAbove={PAIN_LIMIT} />
          </Card>
        )}

        <AdjustmentNote adjustments={workout.adjustments} reason={workout.reason} dropPct={workout.cmjDrop} kneeReasons={knee?.reasons} />

        {(day.state === 'fair' || day.state === 'poor') && (
          <View style={[styles.dayNote, day.state === 'poor' && { borderColor: colors.warn }]}>
            <Text style={[styles.dayTitle, day.state === 'poor' && { color: colors.warn }]}>{tr('今天状态{STATE_LABEL}', { STATE_LABEL: STATE_LABEL[day.state] })}</Text>
            {day.reasons.map((r) => (
              <Text key={r} style={styles.dayLine}>
                · {r}
              </Text>
            ))}
            {allowance && <Text style={styles.dayLine}>{allowance}</Text>}
            {day.state === 'poor' && <Text style={styles.dayLine}>{tr('今天的成绩不计入进步趋势。')}</Text>}
          </View>
        )}

        {session.items.map((p) => {
          const family = loadFamily(p.code);
          const lift = LOAD_FROM_VBT[family];
          const last = lastPrefill(p.code, performed, loads);
          // VBT / 1RM first, then last time's weight eased for the day. Reps have no 1RM path.
          const eased = last.loadKg != null ? setTarget(last.loadKg, null, day.state, day.block) : null;
          const suggestion = suggested[family];
          const origin = originCode(workout.swaps, p.code);
          const adj = adjustments.find((a) => a.code === p.code || a.code === origin);
          const badge = adjustmentBadge({
            change: adj?.change ?? null,
            cause: adj?.cause,
            reason: workout.reason,
            kneeReasons: knee?.reasons ?? [],
            eased: (suggestion?.loadFactor ?? eased?.loadFactor ?? 1) < 1,
            stateLabel: STATE_LABEL[day.state],
          });
          const alt = BACKUPS[p.code];
          const loggedNos = sets.filter((s) => s.exercise_code === p.code).map((s) => s.set_no);
          const nos = [...Array.from({ length: p.sets }, (_, i) => i + 1), ...loggedNos.filter((n) => n > p.sets).sort((a, b) => a - b)];
          return (
          <Card key={p.code} style={{ gap: 8 }}>
            <View style={styles.exHead}>
              <Text style={text.section}>{p.name}</Text>
              <Text style={styles.dose}>{formatPrescription(p)}</Text>
              {badge ? (
                <Text style={styles.badge} numberOfLines={1} accessibilityLabel={badge}>
                  {badge}
                </Text>
              ) : null}
            </View>
            {(demoFor(p.code) || !done) && (
              <View style={styles.exActions}>
                {demoFor(p.code) && (
                  <ActionPill
                    role="link"
                    label={tr('{name}怎么做', { name: p.name })}
                    onPress={() => router.push({ pathname: '/exercise/[code]', params: { code: p.code } })}
                    textStyle={styles.demoLink}
                    text={tr('怎么做 ›')}
                  />
                )}
                {!done && canSwap(session.items, p.code) && alt && (
                  <ActionPill
                    label={tr('换成{name}', { name: alt.name })}
                    onPress={() => swap(p)}
                    textStyle={styles.demoLink}
                    text={tr('换成{name}', { name: alt.name })}
                  />
                )}
                {!done && (
                  <ActionPill
                    label={tr('开始{name}的休息', { name: p.name })}
                    onPress={() => startRest(p)}
                    textStyle={styles.textBtnLabel}
                    text={tr('休息')}
                  />
                )}
              </View>
            )}
            {p.cue ? <Text style={text.caption}>{p.cue}</Text> : null}
            {personalNote(p.code, personal) && <Text style={styles.suggest}>{personalNote(p.code, personal)}</Text>}
            {suggestion && <SuggestionLine p={p} s={suggestion} />}
            {!suggestion && isLoaded(p) && (eased?.loadFactor ?? 1) < 1 && (
              <Text style={styles.suggest}>{tr('上次 {loads} kg，今天状态{STATE_LABEL}，建议 {kg} kg', { loads: last.loadKg, STATE_LABEL: STATE_LABEL[day.state], kg: eased!.kg })}</Text>
            )}
            {lift && !done && (
              <WarmupRow
                usualKg={warmupKg[lift] ?? null}
                reading={day.warmup}
                onLog={(kg, v) => logWarmup(lift, kg, v)}
                onFilm={(kg) =>
                  router.push({
                    pathname: '/vbt/track',
                    params: {
                      lift,
                      session: `warmup-${workout.id}-${lift}`,
                      load: String(kg),
                      warmup: '1',
                    },
                  })
                }
              />
            )}
            {nos.map((n) => {
              const entry = logged(p.code, n);
              const prev = logged(p.code, n - 1);
              // This workout's previous set, then the VBT-based weight, then what was lifted last time (eased for the day).
              const prevKg = prev?.load_kg ?? suggestion?.kg ?? eased?.kg ?? null;
              const suggestedReps = prev?.reps ?? last.reps ?? p.reps;
              return (
                <SetRow
                  key={n}
                  p={p}
                  setNo={n}
                  entry={entry}
                  suggestedKg={prevKg}
                  suggestedReps={suggestedReps}
                  minV={suggestion?.minV ?? null}
                  tracksVelocity={lift != null}
                  locked={done}
                  onToggle={(e) => toggle(p, n, e)}
                  onDuplicate={entry && !done ? () => duplicate(p, entry) : undefined}
                  onDelete={entry && !done ? () => removeSet(entry) : undefined}
                  onFilm={
                    lift
                      ? (kg) =>
                          router.push({
                            pathname: '/vbt/track',
                            params: {
                              lift,
                              session: `workout-${workout.id}-${lift}`,
                              load: String(kg),
                              workoutId: String(workout.id),
                              exerciseCode: p.code,
                              setNo: String(n),
                              targetReps: String(p.reps),
                              ...(p.rpe != null ? { targetRpe: String(p.rpe) } : {}),
                            },
                          })
                      : undefined
                  }
                  onReplay={entry?.trial_id != null ? () => router.push({ pathname: '/vbt/replay', params: { trialId: String(entry.trial_id) } }) : undefined}
                />
              );
            })}
            {!done && stopWhy(p) && (
              <FadeIn style={styles.stop}>
                <Text style={styles.stopTitle}>{tr('今天到这里为止')}</Text>
                <Text style={styles.dayLine}>{tr('{why}。{name}剩下的组今天不做了，硬练只会积累疲劳。', { why: stopWhy(p), name: p.name })}</Text>
              </FadeIn>
            )}
          </Card>
          );
        })}
      </ScrollView>
      {rest && <RestOverlay key={rest.id} seconds={rest.seconds} reduce={reduce} onClose={closeRest} />}
      {undo && (
        <View style={styles.undoBar}>
          <Text style={styles.undoText}>{tr('已删除第 {setNo} 组', { setNo: undo.set_no })}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={tr('撤销删除')} hitSlop={8} onPress={restore} style={styles.textBtn}>
            <Text style={styles.undoBtn}>{tr('撤销')}</Text>
          </Pressable>
        </View>
      )}
      <View style={styles.footer}>
        {done ? <Button label={tr('返回训练页')} variant="secondary" onPress={() => router.back()} /> : <Button label={tr('完成训练')} onPress={finish} busy={finishing} />}
      </View>
    </SafeAreaView>
  );
}

/** Compact single-row pill action inside an exercise card (demo, swap, rest) with spring press scale and 44pt+ hit area. */
function ActionPill({ label, text: caption, role = 'button', textStyle, onPress }: { label: string; text: string; role?: 'button' | 'link'; textStyle: object; onPress: () => void }) {
  const press = usePressScale(0.97);
  return (
    <Pressable
      accessibilityRole={role}
      accessibilityLabel={label}
      hitSlop={4}
      pressRetentionOffset={12}
      onPressIn={press.onPressIn}
      onPressOut={press.onPressOut}
      onPress={() => {
        tick();
        onPress();
      }}
    >
      <Animated.View style={[styles.textBtn, press.style]}>
        <Text style={textStyle}>{caption}</Text>
      </Animated.View>
    </Pressable>
  );
}

/** The VBT-based weight, eased for the day, and the bar speed it should move at. */
function SuggestionLine({ p, s }: { p: Prescription; s: LoadSuggestion }) {
  const eased = s.loadFactor < 1 ? tr('，今天按状态减到 {kg} kg', { kg: s.kg }) : '';
  const line =
    s.minV != null
      ? tr(' · 达标线 {minV} m/s{p}', { minV: decimal(s.minV, 2), p: s.velocityTolerance > 0 && s.targetV != null ? tr('（目标 {targetV}，今天允许慢 {velocityTolerance}%）', { targetV: decimal(s.targetV, 2), velocityTolerance: Math.round(s.velocityTolerance * 100) }) : '' })
      : '';
  return (
    <Text style={styles.suggest}>{tr('按{p} 1RM {oneRm} kg，{reps} 次 @ RPE {rpe} 建议 {baseKg} kg{eased}{line}', { p: s.source === 'tested' ? tr('实测') : tr(' VBT 估算'), oneRm: Math.round(s.oneRm), reps: p.reps, rpe: formatRpe(p.rpe ?? 8), baseKg: s.baseKg, eased, line })}</Text>
  );
}

/** A warm-up set at the usual load; its bar speed against the last 30 days is one of the day's signals. */
function WarmupRow({
  usualKg,
  reading,
  onLog,
  onFilm,
}: {
  usualKg: number | null;
  reading: DayReading['warmup'];
  onLog: (kg: number, v: number) => void;
  onFilm: (kg: number) => void;
}) {
  const [kg, setKg] = useState('');
  const [v, setV] = useState('');
  const load = parseNumber(kg) ?? usualKg;
  const velocity = parseNumber(v);
  const ok = load != null && load > 0 && velocity != null && velocity > 0 && velocity < 3;

  function save() {
    if (!ok) return Alert.alert(tr('请检查数字'), tr('填热身重量和最快一次的平均速度（m/s）'));
    onLog(load!, velocity!);
    setV('');
  }

  function film() {
    if (load == null || !(load > 0)) return Alert.alert(tr('先填热身重量'));
    onFilm(load);
  }

  return (
    <View style={styles.warmup}>
      <Text style={text.caption}>
        {reading
          ? tr('热身 {load} kg：{v} m/s，是 30 天均值 {mean} 的 {pct}%（{STATE_LABEL}）', { load: reading.load, v: decimal(reading.v, 2), mean: decimal(reading.mean, 2), pct: Math.round(reading.pct * 100), STATE_LABEL: STATE_LABEL[reading.state] })
          : tr('热身速度：用平时的热身重量做一组，填最快一次的平均速度，和 30 天均值比判断今天的状态')}
      </Text>
      <View style={styles.setRow}>
        <Text style={styles.setNo}>{tr('热')}</Text>
        <View style={styles.fields}>
          <Field value={kg} onChange={setKg} placeholder={usualKg != null ? String(usualKg) : '—'} unit="kg" label={tr('热身重量')} editable decimal />
          <Field value={v} onChange={setV} placeholder="0.00" unit="m/s" label={tr('热身速度')} editable decimal />
          <PressScale scale={0.94} hitSlop={6} accessibilityLabel={tr('录像测热身速度')} onPress={film} style={styles.iconBtn}>
            <Icon name="camera" size={18} color={colors.accent} />
          </PressScale>
        </View>
        <Button label={tr('记录')} variant="secondary" onPress={save} />
      </View>
    </View>
  );
}

function SetRow({
  p,
  setNo,
  entry,
  suggestedKg,
  suggestedReps,
  minV,
  tracksVelocity,
  locked,
  onToggle,
  onDuplicate,
  onDelete,
  onFilm,
  onReplay,
}: {
  p: Prescription;
  setNo: number;
  entry: LoggedSet | undefined;
  suggestedKg: number | null;
  /** Last session's reps, or the prescription when there is no history. */
  suggestedReps: number;
  /** Today's pass line for the set's bar speed. */
  minV: number | null;
  tracksVelocity: boolean;
  locked: boolean;
  onToggle: (e: LoggedSet | null) => void;
  onDuplicate?: () => void;
  onDelete?: () => void;
  onFilm?: (kg: number) => void;
  onReplay?: () => void;
}) {
  const loaded = isLoaded(p);
  const checkPress = usePressScale(0.94);
  const [reps, setReps] = useState(entry ? String(entry.reps) : '');
  const [kg, setKg] = useState(entry?.load_kg != null ? String(entry.load_kg) : '');
  const [rpe, setRpe] = useState(entry?.rpe != null ? formatRpe(entry.rpe) : '');
  const [v, setV] = useState(entry?.mean_velocity != null ? decimal(entry.mean_velocity, 2) : '');
  // A ticked set shows what was logged; taking the tick back leaves those numbers in place to fix, not blank boxes.
  const [shown, setShown] = useState(entry);
  if (entry !== shown) {
    setShown(entry);
    if (entry) {
      setReps(String(entry.reps));
      setKg(entry.load_kg != null ? String(entry.load_kg) : '');
      setRpe(entry.rpe != null ? formatRpe(entry.rpe) : '');
      setV(entry.mean_velocity != null ? decimal(entry.mean_velocity, 2) : '');
    }
  }
  const checked = entry != null;
  const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));
  const below = entry?.mean_velocity != null && minV != null && entry.mean_velocity < minV;

  function press() {
    if (checked) return onToggle(null);
    const r = num(reps) ?? suggestedReps;
    const load = loaded ? (num(kg) ?? suggestedKg) : null;
    const velocity = tracksVelocity ? num(v) : null;
    const rpeLogged = num(rpe) ?? p.rpe ?? null;
    const problem = setProblem({ reps: r, loadKg: load, rpe: rpeLogged, velocity });
    if (problem) {
      Alert.alert(tr('请检查数字'), problem);
      return;
    }
    onToggle({ exercise_code: p.code, set_no: setNo, reps: Math.round(r), load_kg: load, rpe: rpeLogged, mean_velocity: velocity });
  }

  function film() {
    if (!onFilm) return;
    const load = num(kg) ?? suggestedKg;
    if (load == null || load < 0) return Alert.alert(tr('先填这一组的重量'));
    onFilm(load);
  }

  return (
    <View style={[styles.setRow, checked && styles.setRowDone, below && styles.setRowBelow]}>
      <Text style={styles.setNo}>{setNo}</Text>
      {/* Up to four fields: on a phone they wrap onto a second line, so the tick never leaves the screen. */}
      <View style={styles.fields}>
        <Field value={reps} onChange={setReps} placeholder={String(suggestedReps)} unit={p.perSide ? tr('次/侧') : tr('次')} editable={!checked && !locked} />
        {loaded && <Field value={kg} onChange={setKg} placeholder={suggestedKg != null ? String(suggestedKg) : '—'} unit="kg" editable={!checked && !locked} decimal />}
        {p.rpe != null && <Field value={rpe} onChange={setRpe} placeholder={formatRpe(p.rpe)} unit="RPE" editable={!checked && !locked} decimal />}
        {tracksVelocity && <Field value={v} onChange={setV} placeholder={minV != null ? decimal(minV, 2) : '—'} unit="m/s" editable={!checked && !locked} decimal />}
      </View>
      {tracksVelocity && !checked && !locked && onFilm && (
        <PressScale scale={0.94} hitSlop={6} accessibilityLabel={tr('录像测 {name} 第 {setNo} 组速度', { name: p.name, setNo })} onPress={film} style={styles.iconBtn}>
          <Icon name="camera" size={18} color={colors.accent} />
        </PressScale>
      )}
      {onReplay && (
        <PressScale scale={0.94} hitSlop={6} accessibilityLabel={tr('查看 {name} 第 {setNo} 组轨迹视频', { name: p.name, setNo })} onPress={onReplay} style={styles.iconBtn}>
          <Icon name="play" size={18} color={colors.accent} />
        </PressScale>
      )}
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled: locked }}
        accessibilityLabel={tr('{name} 第 {setNo} 组{p}', { name: p.name, setNo, p: checked ? tr('已完成') : '' })}
        disabled={locked}
        hitSlop={4}
        pressRetentionOffset={12}
        onPressIn={checkPress.onPressIn}
        onPressOut={checkPress.onPressOut}
        onPress={press}
      >
        <Animated.View style={[styles.check, checked && styles.checkDone, checkPress.style]}>
          <Swap id={checked} pop>
            <Icon name="check" size={18} strokeWidth={3} color={checked ? colors.onAccent : colors.textFaint} />
          </Swap>
        </Animated.View>
      </Pressable>
      {onDuplicate && (
        <Pressable accessibilityRole="button" accessibilityLabel={tr('复制 {name} 第 {setNo} 组', { name: p.name, setNo })} hitSlop={8} onPress={onDuplicate} style={styles.textBtn}>
          <Text style={styles.textBtnLabel}>{tr('复制')}</Text>
        </Pressable>
      )}
      {onDelete && (
        <Pressable accessibilityRole="button" accessibilityLabel={tr('删除 {name} 第 {setNo} 组', { name: p.name, setNo })} hitSlop={8} onPress={onDelete} style={styles.textBtn}>
          <Text style={[styles.textBtnLabel, { color: colors.record }]}>{tr('删除')}</Text>
        </Pressable>
      )}
    </View>
  );
}

/** Counts down a rest, holds the screen awake, then flashes. Less motion skips the fade and still shows the flash. */
function RestOverlay({ seconds, reduce, onClose }: { seconds: number; reduce: boolean | null; onClose: () => void }) {
  useKeepAwake('workout-rest');
  const [endsAt] = useState(() => Date.now() + seconds * 1000);
  const [now, setNow] = useState(() => Date.now());
  const [phase, setPhase] = useState<'run' | 'flash'>('run');
  const [opacity] = useState(() => new Animated.Value(1));
  const ended = useRef(false);
  const left = restRemaining(endsAt, now);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (phase !== 'run' || left > 0 || ended.current) return;
    ended.current = true;
    setPhase('flash');
    // A loud room: the buzz has to carry when the flash is easy to miss at the edge of the eye.
    void Promise.resolve(Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)).catch(() => {});
    void Promise.resolve(Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy)).catch(() => {});
    AccessibilityInfo.announceForAccessibility(tr('休息结束'));
  }, [phase, left]);

  useEffect(() => {
    if (phase !== 'flash') return;
    if (reduce === false) {
      opacity.setValue(0);
      Animated.sequence([
        Animated.timing(opacity, { toValue: 1, duration: 80, easing: ease, useNativeDriver: true }),
        Animated.delay(420),
        Animated.timing(opacity, { toValue: 0, duration: 200, easing: ease, useNativeDriver: true }),
      ]).start();
    }
    const id = setTimeout(onClose, 700);
    return () => clearTimeout(id);
  }, [phase, reduce, onClose, opacity]);

  if (phase === 'flash') {
    return (
      <Animated.View style={[styles.flash, reduce === false && { opacity }]} accessibilityLabel={tr('休息结束')} accessibilityLiveRegion="assertive">
        <Text style={styles.flashText}>{tr('休息结束')}</Text>
      </Animated.View>
    );
  }

  const clock = formatClock(left);
  return (
    <View style={styles.restBar}>
      <Text style={styles.restTime} accessibilityLabel={tr('休息 {clock}', { clock })}>
        {tr('休息')} {clock}
      </Text>
      <Pressable accessibilityRole="button" accessibilityLabel={tr('跳过休息')} hitSlop={8} onPress={onClose}>
        <Text style={styles.restSkip}>{tr('跳过休息')}</Text>
      </Pressable>
    </View>
  );
}

function Field({
  value,
  onChange,
  placeholder,
  unit,
  label,
  editable,
  decimal,
}: {
  value: string;
  onChange: (s: string) => void;
  placeholder: string;
  unit: string;
  /** Spoken name; defaults to the unit. */
  label?: string;
  editable: boolean;
  decimal?: boolean;
}) {
  return (
    <View style={styles.field}>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.textMuted}
        keyboardType={decimal ? 'decimal-pad' : 'number-pad'}
        editable={editable}
        style={styles.input}
        accessibilityLabel={label ?? unit}
      />
      <Text style={styles.unit}>{unit}</Text>
    </View>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={text.caption}>{label}</Text>
      <Text style={styles.statValue}>
        {value}
        {unit ? <Text style={styles.unit}> {unit}</Text> : null}
      </Text>
    </View>
  );
}

/** How hard the whole session was and how long it took: session RPE × minutes is the training load (domain/load.ts). */
function SessionLoad({ workout, onSave }: { workout: Workout; onSave: (v: { rpe: number | null; minutes: number | null }) => void }) {
  const [minutes, setMinutes] = useState(String(workout.durationMin ?? workoutMinutes(workout.startedAt, workout.finishedAt) ?? ''));
  const rpe = workout.sessionRpe ?? null;
  const typed = parseNumber(minutes);
  // The number pad has no return key, so the box may never lose focus before the page is left: minutes typed and not
  // yet saved are saved on the way out.
  const unsaved = useRef<{ rpe: number | null; minutes: number | null } | null>(null);
  const save = useRef(onSave);
  useEffect(() => {
    save.current = onSave;
  }, [onSave]);
  useEffect(
    () => () => {
      if (unsaved.current) save.current(unsaved.current);
    },
    [],
  );
  const load = sessionLoad(workout.durationMin ?? null, rpe);
  return (
    <View style={{ gap: 8 }}>
      <ScoreScale label={tr('整节课多累（RPE）')} value={rpe} onPick={(r) => {
          unsaved.current = null;
          onSave({ rpe: r, minutes: typed });
        }} hint={tr('0 很轻松 · 10 用尽全力')} />
      <View style={styles.minutes}>
        <Text style={styles.minutesLabel}>{tr('训练时长')}</Text>
        <TextInput
          value={minutes}
          onChangeText={(t) => {
            setMinutes(t);
            unsaved.current = { rpe, minutes: parseNumber(t) };
          }}
          // onBlur, not onEndEditing: react-native-web never calls onEndEditing, so the web app never saved the minutes.
          onBlur={() => {
            unsaved.current = null;
            onSave({ rpe, minutes: typed });
          }}
          keyboardType="number-pad"
          accessibilityLabel={tr('训练时长（分钟）')}
          style={styles.minutesInput}
        />
        <Text style={text.caption}>{tr('分钟')}</Text>
      </View>
      {load != null && <Text style={text.caption}>{tr('这节负荷 {load}（RPE × 分钟）', { load: Math.round(load) })}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  minutes: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  minutesLabel: { flex: 1, color: colors.text, fontSize: 14, fontWeight: '600' },
  minutesInput: { width: 72, height: 40, borderRadius: 10, backgroundColor: colors.surfaceRaised, color: colors.text, fontFamily: fonts.numeric, fontSize: 18, textAlign: 'center' },
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
  exHead: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 },
  exActions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  dose: { color: colors.accent, fontFamily: fonts.numeric, fontSize: 16 },
  badge: { flexGrow: 1, flexShrink: 1, color: colors.warn, fontSize: 12, fontWeight: '700' },
  demoLink: { color: colors.accent, fontSize: 13, fontWeight: '700' },
  suggest: { color: colors.warn, fontSize: 12 },
  dayNote: { borderRadius: radius.row, borderWidth: 1, borderColor: colors.border, padding: 12, gap: 4 },
  dayTitle: { color: colors.text, fontSize: 13, fontWeight: '700' },
  dayLine: { color: colors.textSoft, fontSize: 12, lineHeight: 18 },
  warmup: { gap: 4, paddingBottom: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.divider },
  setRowBelow: { borderWidth: 1, borderColor: colors.warn },
  stop: { borderRadius: radius.row, borderWidth: 1, borderColor: colors.warn, padding: 12, gap: 4 },
  stopTitle: { color: colors.warn, fontSize: 13, fontWeight: '700' },
  setRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, paddingVertical: 8, paddingHorizontal: 8, borderRadius: 12 },
  textBtn: { minHeight: 40, paddingHorizontal: 10, borderRadius: 10, backgroundColor: colors.surfaceRaised, alignItems: 'center', justifyContent: 'center' },
  textBtnLabel: { color: colors.text, fontSize: 13, fontWeight: '700' },
  setRowDone: { backgroundColor: colors.accentTile },
  setNo: { width: 18, color: colors.textMuted, fontFamily: fonts.numeric, fontSize: 16, textAlign: 'center', fontVariant: ['tabular-nums'] },
  fields: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 10, rowGap: 6 },
  field: { flexDirection: 'row', alignItems: 'baseline', gap: 3 },
  // A fixed width: a web <input> is otherwise ~20 characters wide and pushes the row off the screen.
  input: { width: 56, height: 36, paddingHorizontal: 8, borderRadius: 10, backgroundColor: colors.surfaceRaised, color: colors.text, fontFamily: fonts.numeric, fontSize: 18, textAlign: 'center', fontVariant: ['tabular-nums'] },
  unit: { color: colors.textMuted, fontSize: 11 },
  check: { width: 40, height: 40, borderRadius: 10, borderWidth: 1.5, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  checkDone: { backgroundColor: colors.accent, borderColor: colors.accent },
  iconBtn: { width: 34, height: 34, borderRadius: 10, backgroundColor: colors.surfaceRaised, alignItems: 'center', justifyContent: 'center' },
  stats: { flexDirection: 'row', gap: 8 },
  statValue: { color: colors.text, fontFamily: fonts.numericBold, fontSize: 26 },
  footer: { paddingHorizontal: 16, paddingTop: 8 },
  undoBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginHorizontal: 16, marginBottom: 8, paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.row, backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, gap: 12 },
  undoText: { flex: 1, color: colors.text, fontSize: 15, fontWeight: '700' },
  undoBtn: { color: colors.accent, fontSize: 16, fontWeight: '700' },
  restBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginHorizontal: 16, marginBottom: 8, paddingHorizontal: 14, paddingVertical: 12, borderRadius: radius.row, backgroundColor: colors.text, gap: 12 },
  restTime: { color: colors.bg, fontFamily: fonts.numeric, fontSize: 28 },
  restSkip: { color: colors.bg, fontSize: 16, fontWeight: '700' },
  // Near-black on the paper ground, paper text on it: readable across a gym when the rest ends.
  flash: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.text, alignItems: 'center', justifyContent: 'center', zIndex: 30 },
  flashText: { color: colors.bg, fontSize: 42, fontWeight: '800' },
});
