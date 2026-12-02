import Slider from '@react-native-community/slider';
import { useEventListener } from 'expo';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useVideoPlayer, VideoView, type VideoPlayer } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { Alert, Animated, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AutoMarker } from '@/components/AutoMarker';
import { impact, tick, usePressScale } from '@/components/motion';
import { Button, Chip, Empty } from '@/components/ui';
import { VIDEO_FILL } from '@/components/videoFill';
import { addTrial, ensureSession } from '@/db/repo';
import { recalibrateTouches, touchOffsetFor } from '@/db/touch';
import { parseNumber } from '@/domain/entry';
import { frameCount, frameToSeconds, markingRates } from '@/domain/jump';
import { nextClip, queuedCount } from '@/domain/importQueue';
import { markedTrial, markProfile, returnsToLogger } from '@/domain/marking';
import { getMetric } from '@/domain/metrics';
import { parseSlamSetup } from '@/domain/slam';
import { calibrationProblem } from '@/domain/touch';
import { decimal, tr } from '@/i18n';
import { probeFrameRate } from '@/media/frameRate';
import { isWeb } from '@/media/runtime';
import { useAthlete } from '@/state/athlete';
import { colors, fonts, radius } from '@/theme';

const FPS_CHOICES = [60, 120, 240];

// AVPlayer seeks exactly by default (zero tolerance), so this lands on the requested frame.
function seekToFrame(player: VideoPlayer, frame: number, fps: number) {
  player.currentTime = frameToSeconds(frame, fps);
}

export default function Mark() {
  const params = useLocalSearchParams<{ metric: string; session: string; uri: string; fps: string; from?: string; load?: string; reps?: string; rom?: string; box?: string; asset?: string; queue?: string; source?: string; stature?: string; ball?: string }>();
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const def = getMetric(params.metric);
  const profile = def ? markProfile(def, { reachCm: current?.standing_reach_cm ?? undefined, slam: parseSlamSetup(params) ?? undefined }) : null;
  const player = useVideoPlayer(params.uri, (p) => {
    p.muted = true;
    p.pause();
  });

  const [duration, setDuration] = useState(0);
  const [detectedFps, setDetectedFps] = useState<number | null>(null);
  const [captureOverride, setCaptureOverride] = useState<number | null>(null);
  const [frame, setFrame] = useState(0);
  // The marks, in the profile's order: take-off/landing for a jump, start/finish for a sprint, touch-down/take-off/landing for a drop jump.
  const [marks, setMarks] = useState<(number | null)[]>([]);
  // Marked by hand: automatic detection then only offers what it finds.
  const [byHand, setByHand] = useState(false);
  const [saving, setSaving] = useState(false);
  // Attempts already saved from this clip.
  const [saved, setSaved] = useState(0);
  // A filmed touch: what the hand was read to touch on the wall (optional), and the athlete's calibration so far.
  const [touchedRaw, setTouchedRaw] = useState('');
  const [offset, setOffset] = useState<number | null>(null);
  const isTouch = def?.plusReach === true;

  useEffect(() => {
    if (isTouch && current) touchOffsetFor(db, current.id).then(setOffset);
  }, [db, current, isTouch]);

  useEventListener(player, 'sourceLoad', ({ duration: d, availableVideoTracks }) => {
    setDuration(d);
    const rate = availableVideoTracks[0]?.frameRate;
    if (rate && rate > 0) setDetectedFps(Math.round(rate));
  });

  // The web player sends no sourceLoad: take the length once it can play, and time the frames for the rate.
  useEventListener(player, 'statusChange', ({ status }) => {
    if (status === 'readyToPlay') setDuration((d) => d || player.duration);
  });
  useEffect(() => {
    let alive = true;
    probeFrameRate(params.uri).then((rate) => alive && rate != null && setDetectedFps((d) => d ?? rate));
    return () => {
      alive = false;
    };
  }, [params.uri]);

  // Frames are stepped at the file's own rate and measured at the rate they were captured.
  // Filmed in the app: real time, so the frame rate is never asked for (an import may be a slow-motion export).
  const camera = params.source === 'camera';
  const { file: fileFps, capture: fps } = markingRates({ detected: detectedFps, chosen: camera ? null : captureOverride, reported: Number(params.fps) || 0 });
  const looksSlowMo = !camera && detectedFps != null && detectedFps < 100;
  const fpsChoices = detectedFps == null ? FPS_CHOICES : [fileFps, ...FPS_CHOICES.filter((f) => f > fileFps)];
  const total = frameCount(duration, fileFps);
  const last = Math.max(0, total - 1);

  function show(f: number, rate = fileFps) {
    setFrame(f);
    seekToFrame(player, f, rate);
  }

  const go = (n: number) => show(Math.max(0, Math.min(last, Math.round(n))));

  function stepBy(delta: number) {
    setFrame((cur) => {
      const next = Math.max(0, Math.min(last, cur + delta));
      seekToFrame(player, next, fileFps);
      return next;
    });
  }

  function changeFps(next: number) {
    setCaptureOverride(next);
    if (detectedFps != null) return;
    // Without a detected file rate the choice also sets the frame step: keep the same moment.
    show(Math.round((frame / fileFps) * next), next);
    setMarks([]);
  }

  function mark(i: number) {
    impact('light');
    setByHand(true);
    setMarks((m) => profile!.marks.map((_, j) => (j === i ? frame : (m[j] ?? null))));
  }

  if (!profile) return <Empty title={tr('这个项目不能用录像测量')} />;
  const marked = profile.marks.map((_, i) => marks[i] ?? null);
  const result = profile.measure(marked, fps);
  const touched = isTouch && result.ok ? parseNumber(touchedRaw) : null;
  const touchProblem = touched != null && result.ok ? calibrationProblem(touched, result.value) : null;

  // A logger needs new settings (load, box) for every attempt, so only plain tests mark several jumps in one clip.
  const logger = returnsToLogger(params.from);
  // More clips picked with this one go next; the result comes after the last.
  const nextRoute = nextClip(params);
  const goResult = () =>
    nextRoute
      ? router.replace(nextRoute)
      : router.replace({ pathname: '/measure/result', params: { metric: params.metric, session: params.session, ...(params.from ? { from: params.from } : {}) } });
  const queued = queuedCount(params.queue);

  /** Saves the marked attempt; `next` stays on this clip to mark the next jump from where this one landed. */
  async function save(next = false) {
    if (!result.ok || !current || touchProblem) return;
    setSaving(true);
    try {
      await ensureSession(db, params.session, current.id, params.metric);
      // The clip stays in the photo library (its id is in the detail); copying every one filled the phone.
      await addTrial(db, { session_id: params.session, ...markedTrial(result, marked, fps, params, { touchedCm: touched, offsetCm: offset }) });
      // A new wall reading moves the earlier filmed touches onto the same scale.
      if (touched != null) setOffset(await recalibrateTouches(db, current.id));
      setTouchedRaw('');
      // A VBT set or a profile jump goes straight back to its log (capture and marking are the two screens above it).
      if (logger) return router.dismiss(2);
      if (!next) return goResult();
      setSaved((n) => n + 1);
      setMarks([]);
      setSaving(false);
    } catch (e) {
      Alert.alert(tr('保存失败'), String(e));
      setSaving(false);
    }
  }

  // Past every mark that is set and not after the current frame.
  const firstAhead = marked.findIndex((m) => m == null || frame < m);
  const phaseIndex = firstAhead === -1 ? marked.length : firstAhead;
  const phase = profile.phases[phaseIndex];
  const markColors = marked.length === 3 ? [colors.purple, colors.blue, colors.warn] : [colors.blue, colors.warn];
  const phaseColor = [colors.textMuted, ...(marked.length === 3 ? [colors.purple, colors.accent] : [colors.accent]), colors.warn][phaseIndex];

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
        <View style={styles.video}>
          <VideoView player={player} nativeControls={false} contentFit="contain" style={VIDEO_FILL} />
          <View style={styles.frameBadge}>
            <Text style={styles.frameText}>#{frame}</Text>
            <Text style={styles.frameTime}>{Math.round((frame / fps) * 1000)} ms</Text>
          </View>
          <View style={[styles.phase, { borderColor: phaseColor }]}>
            <Text style={[styles.phaseText, { color: phaseColor }]}>{phase}</Text>
          </View>
        </View>

        {/* The web version has no WebView to read frames with. */}
        {!isWeb && def && (def.capture.includes('flight') || def.capture.includes('contact')) && total > 0 && (
          <AutoMarker
            key={`${params.uri}@${fps}`}
            uri={params.uri}
            fileFps={fileFps}
            captureFps={fps}
            frames={total}
            kind={profile.marks.length === 3 ? 'drop' : 'jump'}
            keep={byHand}
            onPick={(found) => {
              setMarks(found);
              show(found[0]);
            }}
          />
        )}

        {!camera && (
          <View style={styles.fpsRow}>
            <Text style={styles.label}>{tr('拍摄帧率{p}', { p: detectedFps ? tr('（视频 {detectedFps} fps）', { detectedFps }) : '' })}</Text>
            <View style={styles.fpsChips}>
              {fpsChoices.map((f) => (
                <Chip key={f} label={String(f)} selected={f === fps} onPress={() => changeFps(f)} />
              ))}
            </View>
          </View>
        )}
        {looksSlowMo && (
          <Text style={[styles.slowMoHint, fps > fileFps && { color: colors.accent }]}>
            {fps > fileFps
              ? tr('按慢动作计算：每帧 = 1/{fps} 秒', { fps })
              : tr('这个视频是 {detectedFps} fps。如果是用 iPhone「慢动作」拍的，拍摄帧率选 240（120 fps 慢动作选 120）。', { detectedFps })}
          </Text>
        )}

        <Slider
          accessibilityLabel={tr('逐帧拖动')}
          minimumValue={0}
          maximumValue={last || 1}
          step={1}
          value={frame}
          onValueChange={go}
          minimumTrackTintColor={colors.accent}
          maximumTrackTintColor={colors.border}
          thumbTintColor={colors.text}
        />

        <View style={styles.stepRow}>
          {[-10, -1, 1, 10].map((d) => (
            <HoldStepButton
              key={d}
              label={tr('{p} {d} 帧', { p: d > 0 ? tr('前进') : tr('后退'), d: Math.abs(d) })}
              text={d > 0 ? `+${d}` : String(d)}
              onStep={() => stepBy(d)}
            />
          ))}
        </View>

        <View style={styles.markRow}>
          {profile.marks.map((m, i) => (
            <MarkButton key={m.title} {...m} value={marked[i]} active={marked[i] != null && marked[i] === frame} color={markColors[i]} onMark={() => mark(i)} onJump={() => marked[i] != null && go(marked[i]!)} />
          ))}
        </View>

        <View style={styles.result}>
          {result.ok ? (
            result.cells.map((c) => (
              <View key={c.label} style={styles.resultCell}>
                <Text style={styles.label}>{c.label}</Text>
                <Text style={[styles.resultValue, c.main && { color: colors.accent }]}>
                  {c.value} <Text style={styles.unit}>{c.unit}</Text>
                </Text>
              </View>
            ))
          ) : (
            <Text style={styles.problem}>{result.message}</Text>
          )}
        </View>
        {result.ok && result.note ? <Text style={styles.slowMoHint}>{result.note}</Text> : null}

        {isTouch && result.ok && (
          <View style={styles.calibrate}>
            <Text style={styles.label}>
              {offset != null
                ? tr('已按你的校准加 {offset} cm。这一跳有墙上或篮板上的刻度的话，填上会更准，也会更新校准。', { offset: decimal(offset, 1) })
                : tr('录像算的摸高通常比实际摸到的低几厘米。这一跳有墙上或篮板上的刻度的话填上，用来校准以后的录像和原地估算。')}
            </Text>
            <TextInput
              accessibilityLabel={tr('墙上摸到的刻度（cm）')}
              value={touchedRaw}
              onChangeText={setTouchedRaw}
              keyboardType="decimal-pad"
              placeholder={tr('墙上摸到的刻度（cm，可选）')}
              placeholderTextColor={colors.textFaint}
              style={styles.input}
            />
            {touchProblem ? <Text style={styles.touchProblem}>{touchProblem}</Text> : null}
          </View>
        )}
      </ScrollView>
      <View style={styles.footer}>
        {queued > 0 && <Text style={styles.savedNote}>{tr('还有 {queued} 段视频，保存后接着看下一段', { queued })}</Text>}
        {saved > 0 && <Text style={styles.savedNote}>{profile.again ? profile.again.saved(saved) : tr('这段视频已存 {saved} 次，可以接着往后标下一跳', { saved })}</Text>}
        {saved > 0 && !result.ok ? (
          <Button label={nextRoute ? tr('看下一段') : tr('看结果')} onPress={goResult} />
        ) : (
          <Button label={tr('保存这一次')} onPress={() => save()} disabled={!result.ok || touchProblem != null} busy={saving} />
        )}
        {!logger && result.ok && <Button label={profile.again?.save ?? tr('保存，接着标这段视频的下一跳')} variant="ghost" onPress={() => save(true)} disabled={saving || touchProblem != null} />}
        {nextRoute && saved === 0 && <Button label={tr('跳过这段，看下一段')} variant="ghost" onPress={() => router.replace(nextRoute)} disabled={saving} />}
      </View>
    </SafeAreaView>
  );
}

/** Steps one frame on tap, and repeats every 65 ms after holding for 280 ms so 240 fps clips are quick to scrub. */
function HoldStepButton({ label, text: caption, onStep }: { label: string; text: string; onStep: () => void }) {
  const press = usePressScale(0.95);
  const stepRef = useRef(onStep);
  useEffect(() => {
    stepRef.current = onStep;
  });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interval = useRef<ReturnType<typeof setInterval> | null>(null);
  const repeated = useRef(false);

  const stop = () => {
    if (timer.current != null) clearTimeout(timer.current);
    if (interval.current != null) clearInterval(interval.current);
    timer.current = null;
    interval.current = null;
  };
  useEffect(() => stop, []);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      pressRetentionOffset={12}
      style={styles.stepWrap}
      onPressIn={() => {
        press.onPressIn();
        repeated.current = false;
        stop();
        timer.current = setTimeout(() => {
          repeated.current = true;
          interval.current = setInterval(() => {
            stepRef.current();
          }, 65);
        }, 280);
      }}
      onPressOut={() => {
        press.onPressOut();
        stop();
      }}
      onPress={() => {
        if (repeated.current) {
          repeated.current = false;
          return;
        }
        tick();
        stepRef.current();
      }}
    >
      <Animated.View style={[styles.step, press.style]}>
        <Text style={styles.stepText}>{caption}</Text>
      </Animated.View>
    </Pressable>
  );
}

function MarkButton({ title, hint, value, active, color, onMark, onJump }: { title: string; hint: string; value: number | null; active: boolean; color: string; onMark: () => void; onJump: () => void }) {
  const press = usePressScale(0.97);
  return (
    <View style={styles.markCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={tr('把当前帧标为{title}', { title })}
        pressRetentionOffset={12}
        onPressIn={press.onPressIn}
        onPressOut={press.onPressOut}
        onPress={onMark}
        style={styles.markWrap}
      >
        <Animated.View style={[styles.markButton, { borderColor: color }, active && styles.markActive, press.style]}>
          <Text style={[styles.markTitle, { color }]}>{tr('标为{title}', { title })}</Text>
          <Text style={styles.markHint}>{hint}</Text>
        </Animated.View>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={tr('跳到{title}', { title })} hitSlop={6} onPress={onJump} disabled={value == null} style={styles.markValueRow}>
        <Text style={[styles.markValue, active && { color }]}>{value == null ? tr('未设') : `#${value}`}</Text>
        {active && <Text style={[styles.markCurrent, { color }]}>{tr('当前帧')}</Text>}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 14 },
  video: { height: 380, borderRadius: radius.card, overflow: 'hidden', backgroundColor: '#000' },
  frameBadge: { position: 'absolute', left: 12, top: 12, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 10, backgroundColor: 'rgba(15,17,21,0.85)', alignItems: 'center' },
  frameText: { color: '#FFFFFF', fontFamily: fonts.numeric, fontSize: 18 },
  frameTime: { color: 'rgba(255,255,255,0.7)', fontFamily: fonts.numeric, fontSize: 12 },
  phase: { position: 'absolute', right: 12, top: 12, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, borderWidth: 1, backgroundColor: colors.surface },
  phaseText: { fontSize: 12, fontWeight: '700' },
  fpsRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  fpsChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  label: { color: colors.textMuted, fontSize: 12 },
  slowMoHint: { color: colors.warn, fontSize: 12, lineHeight: 18 },
  stepRow: { flexDirection: 'row', gap: 8 },
  stepWrap: { flex: 1 },
  step: { minHeight: 44, paddingVertical: 6, paddingHorizontal: 4, borderRadius: 12, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  stepText: { color: colors.text, fontFamily: fonts.numeric, fontSize: 18, fontVariant: ['tabular-nums'] },
  markRow: { flexDirection: 'row', gap: 10, alignItems: 'stretch' },
  markCard: { flex: 1, gap: 6, alignItems: 'center' },
  markWrap: { alignSelf: 'stretch' },
  markButton: { alignSelf: 'stretch', minHeight: 60, paddingHorizontal: 8, paddingVertical: 8, borderRadius: radius.chip, borderWidth: 1.5, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center' },
  markActive: { backgroundColor: colors.accentTile },
  markTitle: { fontSize: 15, fontWeight: '700', textAlign: 'center' },
  markHint: { color: colors.textMuted, fontSize: 11, textAlign: 'center' },
  markValueRow: { flexDirection: 'row', alignItems: 'center', gap: 4, padding: 6 },
  markValue: { color: colors.textSoft, fontFamily: fonts.numeric, fontSize: 16, textAlign: 'center', fontVariant: ['tabular-nums'] },
  markCurrent: { fontSize: 11, fontWeight: '700' },
  result: { minHeight: 84, borderRadius: radius.card, backgroundColor: colors.surface, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around', padding: 12 },
  resultCell: { alignItems: 'center', gap: 2 },
  resultValue: { color: colors.text, fontFamily: fonts.numericBold, fontSize: 36 },
  unit: { color: colors.textMuted, fontSize: 15 },
  problem: { color: colors.textMuted, fontSize: 13, textAlign: 'center', flex: 1 },
  calibrate: { gap: 8 },
  input: { height: 48, borderRadius: 12, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 14, fontSize: 16 },
  touchProblem: { color: colors.warn, fontSize: 12 },
  footer: { paddingHorizontal: 16, paddingTop: 8, gap: 6 },
  savedNote: { color: colors.textMuted, fontSize: 12, textAlign: 'center' },
});
