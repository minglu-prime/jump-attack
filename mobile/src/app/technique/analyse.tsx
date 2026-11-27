import Slider from '@react-native-community/slider';
import { useEventListener } from 'expo';
import { useKeepAwake } from 'expo-keep-awake';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useVideoPlayer, VideoView, type VideoPlayer } from 'expo-video';
import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Rise, tick } from '@/components/motion';
import { OutcomeButtons } from '@/components/OutcomeButtons';
import { PoseReader, type ClipInfo, type PoseReaderHandle } from '@/components/PoseReader';
import { PulseProgress } from '@/components/PulseProgress';
import { Button, Chip, Digits } from '@/components/ui';
import { VIDEO_FILL } from '@/components/videoFill';
import { WebUnsupported } from '@/components/WebUnsupported';
import { addDunkAttempt } from '@/db/dunkAttempts';
import { addTechniqueTake, reachByDay, type TechniqueSource } from '@/db/technique';
import { toISODate } from '@/domain/dates';
import { BALL_NAME, formatJumpHeight, jumpHeightCm, type Ball, type Outcome } from '@/domain/dunkAttempts';
import { frameCount, frameToSeconds, markingRates } from '@/domain/jump';
import { APPROACH_TOUCH } from '@/domain/metrics';
import type { Pt } from '@/domain/pose';
import { analyseTechnique, TAP_PT, TAP_PX, type Markers, type TechniqueProblem, type TechniqueResult } from '@/domain/technique';
import { coarseFrames, coarseStep, denseFrames, denseSquares, framesFromWire, JUMP_WINDOW, MARKER_GAP_M, planWindow, TAP_REACH_S, windowOf } from '@/domain/techniqueRead';
import { flagText, formatError, formatMeasured, METRIC_ORDER, METRIC_TEXT, problemText, shownFlags } from '@/domain/techniqueText';
import { decimal, localized, tr } from '@/i18n';
import { isWeb } from '@/media/runtime';
import { keepTake } from '@/media/takes';
import { useAthlete } from '@/state/athlete';
import { colors, fonts, radius } from '@/theme';

const FPS_CHOICES = [60, 120, 240];

/** A floor line is tapped twice: roughly, then on the picture zoomed this much around the first tap. */
const ZOOM = 4;

/** What the next tap on the picture places. */
type Step = 'athlete' | 'takeoff' | 'back';
const STEPS: { key: Step; label: string; color: string }[] = localized([
  { key: 'athlete', label: '运动员', color: colors.accent },
  { key: 'takeoff', label: '起跳线', color: colors.rim },
  { key: 'back', label: '3 米线', color: colors.purple },
], 'label');

type Phase =
  | { name: 'setup' }
  | { name: 'running'; done: number; total: number; label: string }
  | { name: 'done'; result: TechniqueResult }
  | { name: 'failed'; problem: TechniqueProblem | 'error'; message?: string };

// AVPlayer seeks exactly by default (zero tolerance), so this lands on the requested frame.
function seekToFrame(player: VideoPlayer, frame: number, fps: number) {
  player.currentTime = frameToSeconds(frame, fps);
}

// The page says why (it can't decode the clip, the model won't start, iOS closed it): trying again comes first.
/**
 * What a slow-motion clip timed at its file's rate runs into: its flight lasts eight times too long, and a run-up stride
 * can pass for it. The problem's own advice can't name that cause; the reminder to set the rate can.
 */
const SLOW_MO_PROBLEMS: (TechniqueProblem | 'error')[] = ['no-jump', 'no-plant', 'unclear-jump'];

const READ_FAILED = localized({ what: '没分析完', advice: '点「重新点选」再分析一次，分析时别切到别的 App；还不行就换一段视频。' });

/** Keeps the screen on while it is shown: nobody touches the phone during a read, and Auto-Lock would end the page. */
function StayAwake() {
  useKeepAwake('technique-analyse');
  return null;
}

function styleText(s: TechniqueResult['style']): string {
  return s.kind === 'two' ? tr('双脚起跳') : tr('单脚起跳（{p}脚）', { p: s.foot === 'left' ? tr('左') : tr('右') });
}

/**
 * Measures a run-up jump from a side-on clip (domain/technique.ts): the athlete scrubs to the jump and taps themselves,
 * then the two floor lines (the take-off spot and 3 m back), each on a zoomed picture. The pose page reads the clip
 * around the tap (domain/techniqueRead.ts) and the screen shows every figure with its error, beside the day's run-up
 * touch. It only measures: no diagnosis.
 */
export default function TechniqueAnalyse() {
  if (isWeb) return <WebUnsupported />;
  return <TechniqueAnalyseNative />;
}

function TechniqueAnalyseNative() {
  const params = useLocalSearchParams<{ uri: string; fps: string; source: TechniqueSource; session: string; rim?: string; ball?: Ball }>();
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const camera = params.source === 'camera';
  // A dunk attempt filmed from the attempts screen: saved as the attempt, with its video, by saying how it went.
  const attempt = params.rim && params.ball ? { rimCm: Number(params.rim), ball: params.ball } : null;
  const player = useVideoPlayer(params.uri, (p) => {
    p.muted = true;
    p.pause();
  });
  const reader = useRef<PoseReaderHandle>(null);

  const [duration, setDuration] = useState(0);
  const [detectedFps, setDetectedFps] = useState<number | null>(null);
  const [captureOverride, setCaptureOverride] = useState<number | null>(null);
  const [clip, setClip] = useState<ClipInfo | null>(null);
  const [frame, setFrame] = useState(0);
  const [view, setView] = useState({ w: 0, h: 0 });
  const [step, setStep] = useState<Step | null>('athlete');
  const [athlete, setAthlete] = useState<{ frame: number; at: Pt } | null>(null);
  const [lines, setLines] = useState<{ takeoff?: Pt; back?: Pt }>({});
  const [skipLines, setSkipLines] = useState(false);
  const [zoom, setZoom] = useState<Pt | null>(null);
  const [phase, setPhase] = useState<Phase>({ name: 'setup' });
  const [reach, setReach] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  /** A dunk attempt saved with its video but not analysed. */
  const [recordOnly, setRecordOnly] = useState(false);
  /** Bumped to read the clip on a fresh page after the page failed: the clip wouldn't open, the model wouldn't start. */
  const [readerRun, setReaderRun] = useState(0);

  useEventListener(player, 'sourceLoad', ({ duration: d, availableVideoTracks }) => {
    setDuration(d);
    const rate = availableVideoTracks[0]?.frameRate;
    if (rate && rate > 0) setDetectedFps(Math.round(rate));
  });

  const athleteId = current?.id;
  useEffect(() => {
    if (athleteId != null) reachByDay(db, athleteId).then((days) => setReach(days[toISODate(new Date())] ?? null));
  }, [db, athleteId]);

  // A take filmed in the app is at its real rate; a clip from the library may be slow motion.
  const { file: fileFps, capture: fps } = markingRates({ detected: detectedFps, chosen: camera ? null : captureOverride, reported: Number(params.fps) || 0 });
  const total = frameCount(duration || clip?.duration || 0, fileFps);
  const looksSlowMo = !camera && detectedFps != null && detectedFps < 100;
  const slowMoHint = looksSlowMo && fps <= fileFps ? tr('这个视频是 {detectedFps} fps。如果是用 iPhone「慢动作」拍的，拍摄帧率选 240（120 fps 慢动作选 120）。', { detectedFps }) : null;
  const fpsChoices = detectedFps == null ? FPS_CHOICES : [fileFps, ...FPS_CHOICES.filter((f) => f > fileFps)];

  function show(f: number) {
    setFrame(f);
    seekToFrame(player, f, fileFps);
  }

  // Video pixels ↔ the video box on screen (the player letterboxes the picture).
  const fit = clip && view.w ? Math.min(view.w / clip.width, view.h / clip.height) : 0;
  const ox = clip ? (view.w - clip.width * fit) / 2 : 0;
  const oy = clip ? (view.h - clip.height * fit) / 2 : 0;
  const onScreen = (p: Pt) => ({ x: ox + p.x * fit, y: oy + p.y * fit });

  // The lines, with the finger's miss on the zoomed picture in the clip's px (`TAP_PT`).
  const markers: Markers | null =
    !skipLines && clip && fit > 0 && lines.takeoff && lines.back
      ? { a: lines.back, b: lines.takeoff, distanceM: MARKER_GAP_M, picture: { width: clip.width, height: clip.height }, tapPx: Math.max(TAP_PX, TAP_PT / (ZOOM * fit)) }
      : null;
  const linesDone = skipLines || markers != null;

  const nextStep = (a: typeof athlete, l: typeof lines, skip: boolean): Step | null =>
    !a ? 'athlete' : skip ? null : !l.takeoff ? 'takeoff' : !l.back ? 'back' : null;

  function tap(x: number, y: number) {
    if (!clip || !fit || phase.name !== 'setup' || !step) return;
    // On the zoomed picture, back to where it is on the whole one.
    const p = zoom ? { x: zoom.x + (x - view.w / 2) / ZOOM, y: zoom.y + (y - view.h / 2) / ZOOM } : { x, y };
    const v = { x: (p.x - ox) / fit, y: (p.y - oy) / fit };
    if (v.x < 0 || v.y < 0 || v.x > clip.width || v.y > clip.height) return;
    tick();
    if (step === 'athlete') {
      const a = { frame, at: v };
      setAthlete(a);
      return setStep(nextStep(a, lines, skipLines));
    }
    if (!zoom) return setZoom(p);
    setZoom(null);
    const l = { ...lines, [step]: v };
    setLines(l);
    setStep(nextStep(athlete, l, skipLines));
  }

  function pick(s: Step) {
    setZoom(null);
    if (s !== 'athlete') setSkipLines(false);
    setStep(s);
  }

  function skip() {
    setZoom(null);
    setSkipLines(true);
    setLines({});
    setStep(nextStep(athlete, {}, true));
  }

  async function analyse() {
    const r = reader.current;
    if (!clip || !r || !athlete) return;
    const { width, height } = clip;
    const { forward, backward } = coarseFrames(athlete.frame, total, coarseStep(fps), Math.round(TAP_REACH_S * fps));
    const coarseCount = forward.length + backward.length;
    // The close reading usually asks for the window's frames the coarse pass skipped; the bar is honest once it is known.
    const guess = coarseCount + Math.round((JUMP_WINDOW.before + JUMP_WINDOW.after) * fps * (1 - 1 / coarseStep(fps)));
    const label1 = tr('跟住运动员，粗扫前后 3 秒');
    setPhase({ name: 'running', done: 0, total: guess, label: label1 });
    try {
      const ahead = await r.follow(forward, athlete.at, (n) => setPhase({ name: 'running', done: n, total: guess, label: label1 }));
      const behind = await r.follow(backward, athlete.at, (n) => setPhase({ name: 'running', done: forward.length + n, total: guess, label: label1 }));
      const coarseWire = [...ahead, ...behind];
      const coarse = framesFromWire(coarseWire, width, height, fps);
      const plan = planWindow(coarse, fps, athlete.at);
      if (!plan.ok) return setPhase({ name: 'failed', problem: plan.problem });
      const dense = denseFrames(plan.win, total, coarse.map((f) => f.frame));
      const sum = coarseCount + dense.length;
      const label2 = tr('逐帧读起跳前后');
      const fine = dense.length ? await r.crops(dense, denseSquares(coarse, plan.win.target, dense), (n) => setPhase({ name: 'running', done: coarseCount + n, total: sum, label: label2 })) : [];
      const frames = windowOf(framesFromWire([...coarseWire, ...fine], width, height, fps), plan.win);
      const res = analyseTechnique({ frames, captureFps: fps, markers, target: plan.win.target });
      if (!res.ok) return setPhase({ name: 'failed', problem: res.problem });
      setPhase({ name: 'done', result: res.result });
      show(res.result.events.takeoff);
    } catch (e) {
      setPhase({ name: 'failed', problem: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  async function save() {
    if (phase.name !== 'done' || !current) return;
    setSaving(true);
    try {
      await addTechniqueTake(db, current.id, { sessionId: params.session, result: phase.result, captureFps: fps, source: camera ? 'camera' : 'import', markers, videoUri: camera ? params.uri : null });
      router.back();
    } catch (e) {
      Alert.alert(tr('保存失败'), String(e));
      setSaving(false);
    }
  }

  async function saveAttempt(outcome: Outcome) {
    if (!attempt || !current) return;
    setSaving(true);
    try {
      // A take filmed in the app is already in the app's folder; a picked clip is a temporary copy.
      const videoUri = camera ? params.uri : await keepTake(params.uri);
      const trialId =
        phase.name === 'done' && !recordOnly
          ? await addTechniqueTake(db, current.id, { sessionId: params.session, result: phase.result, captureFps: fps, source: camera ? 'camera' : 'import', markers })
          : null;
      await addDunkAttempt(db, current.id, { rimCm: attempt.rimCm, ball: attempt.ball, outcome, trialId, videoUri });
      router.back();
    } catch (e) {
      Alert.alert(tr('保存失败'), String(e));
      setSaving(false);
    }
  }

  const running = phase.name === 'running';
  const result = phase.name === 'done' ? phase.result : null;
  const ready = clip != null && total > 0 && athlete != null && linesDone;
  const startLabel = !clip ? tr('正在读取视频…') : !athlete ? tr('先点运动员') : !linesDone ? tr('先点两条线，或者跳过') : tr('开始分析');
  const failure = phase.name === 'failed' ? (phase.problem === 'error' ? READ_FAILED : problemText(phase.problem, { camera })) : null;
  const marks = [
    ...(athlete ? [{ key: 'athlete', at: athlete.at, color: colors.accent, label: '' }] : []),
    ...(!skipLines && lines.takeoff ? [{ key: 'takeoff', at: lines.takeoff, color: colors.rim, label: tr('起跳线') }] : []),
    ...(!skipLines && lines.back ? [{ key: 'back', at: lines.back, color: colors.purple, label: tr('3 米') }] : []),
  ];

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <ScrollView contentContainerStyle={styles.content}>
        {attempt && <Text style={styles.cardTitle}>{`${attempt.rimCm} cm · ${BALL_NAME[attempt.ball]}`}</Text>}
        <View
          accessibilityLabel={tr('视频')}
          style={[styles.video, { aspectRatio: clip ? Math.max(0.75, clip.width / clip.height) : 16 / 9 }]}
          onLayout={(e: LayoutChangeEvent) => setView({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}
        >
          <View
            style={[
              StyleSheet.absoluteFill,
              // Zoomed in around the rough tap, which moves to the middle of the box.
              zoom && { transform: [{ translateX: -ZOOM * (zoom.x - view.w / 2) }, { translateY: -ZOOM * (zoom.y - view.h / 2) }, { scale: ZOOM }] },
            ]}
          >
            <VideoView player={player} nativeControls={false} contentFit="contain" style={VIDEO_FILL} />
          </View>
          {/* The page that reads poses: hidden until it runs, then it shows each frame it reads with the athlete's skeleton. */}
          <View style={[StyleSheet.absoluteFill, { opacity: running ? 1 : 0.01 }]} pointerEvents="none">
            <PoseReader
              key={readerRun}
              ref={reader}
              uri={params.uri}
              fileFps={fileFps}
              onReady={setClip}
              onError={(message) => setPhase((p) => (p.name === 'done' ? p : { name: 'failed', problem: 'error', message }))}
              style={StyleSheet.absoluteFill}
            />
          </View>
          {!zoom &&
            !running &&
            fit > 0 &&
            marks.map((m) => {
              const s = onScreen(m.at);
              return m.key === 'athlete' ? (
                <View key={m.key} pointerEvents="none" style={[styles.target, { left: s.x - 18, top: s.y - 18, borderColor: m.color }]} />
              ) : (
                <View key={m.key} pointerEvents="none" style={[styles.line, { left: s.x - 1, top: s.y - 24, backgroundColor: m.color }]}>
                  <Text style={[styles.lineText, { backgroundColor: m.color }]}>{m.label}</Text>
                </View>
              );
            })}
          {zoom && <View pointerEvents="none" style={[styles.cross, { left: view.w / 2 - 14, top: view.h / 2 - 14 }]} />}
          {phase.name === 'setup' && (
            <Pressable accessibilityRole="button" accessibilityLabel={tr('点画面')} style={StyleSheet.absoluteFill} onPress={(e) => tap(e.nativeEvent.locationX, e.nativeEvent.locationY)} />
          )}
          {!running && (
            <View style={styles.badge} pointerEvents="none">
              <Digits style={styles.badgeText}>{`#${frame}`}</Digits>
              <Digits style={styles.badgeTime}>{`${decimal(frame / fps, 2)} s`}</Digits>
            </View>
          )}
        </View>

        {!running && (
          <Slider
            accessibilityLabel={tr('画面位置')}
            minimumValue={0}
            maximumValue={Math.max(1, total - 1)}
            step={1}
            value={frame}
            onValueChange={(v) => {
              setZoom(null);
              show(Math.round(v));
            }}
            minimumTrackTintColor={colors.accent}
            maximumTrackTintColor={colors.border}
            thumbTintColor={colors.text}
          />
        )}

        {phase.name === 'setup' && !recordOnly && (
          <>
            <View style={styles.steps}>
              {STEPS.map((s) => {
                const placed = s.key === 'athlete' ? athlete != null : !skipLines && lines[s.key] != null;
                return <Chip key={s.key} label={`${placed ? '✓ ' : ''}${s.label}`} selected={step === s.key} color={s.color} onPress={() => pick(s.key)} />;
              })}
            </View>
            <Text style={styles.lead}>
              {zoom
                ? tr('放大了：点运动员身体正下方、两脚中间的胶带，别点在脚上。')
                : step === 'athlete'
                  ? tr('拖动进度条到起跳前后，点一下运动员。')
                  : step === 'takeoff'
                    ? tr('点起跳线：拖到运动员跑到这条胶带上的那一帧，先点个大概，放大后点准身体正下方的胶带。')
                    : step === 'back'
                      ? tr('点 3 米线（起跳线往回 3 米那条）：同样拖到运动员跑到它上面的那一帧，点两下。')
                      : skipLines
                        ? tr('没点地上的线：不测助跑速度，长度按重力换算。')
                        : tr('都点好了。分析要读几百帧，大约半分钟到一分钟。')}
            </Text>
            {!skipLines && <Button label={tr('没贴线，跳过')} variant="ghost" onPress={skip} />}
            {!camera && (
              <View style={styles.fpsRow}>
                <Text style={styles.muted}>{tr('拍摄帧率{p}', { p: detectedFps ? tr('（视频 {detectedFps} fps）', { detectedFps }) : '' })}</Text>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {fpsChoices.map((f) => (
                    <Chip key={f} label={String(f)} selected={f === fps} onPress={() => setCaptureOverride(f)} />
                  ))}
                </View>
              </View>
            )}
            {slowMoHint && <Text style={styles.warn}>{slowMoHint}</Text>}
          </>
        )}

        {running && <PulseProgress progress={phase.done / phase.total} label={phase.label} />}
        {running && <StayAwake />}

        {failure && phase.name === 'failed' && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{failure.what}</Text>
            {phase.message && <Text style={styles.muted}>{phase.message}</Text>}
            <Text style={styles.muted}>{tr('建议：{advice}', { advice: failure.advice })}</Text>
            {slowMoHint && SLOW_MO_PROBLEMS.includes(phase.problem) && <Text style={styles.warn}>{slowMoHint}</Text>}
          </View>
        )}

        {result && (
          <>
            <Rise>
              <Summary result={result} fps={fps} reach={reach} />
            </Rise>
            <Rise index={1}>
              <View style={styles.card}>
                {METRIC_ORDER.filter((k) => result.metrics[k]).map((k) => (
                  <View key={k} accessibilityLabel={METRIC_TEXT[k].name} style={styles.metricRow}>
                    <View style={styles.metricHead}>
                      <Text style={styles.metricName}>{METRIC_TEXT[k].name}</Text>
                      <Text style={[styles.metricValue, result.metrics[k]!.status !== 'ok' && { color: colors.textMuted }]}>{formatMeasured(k, result.metrics[k]!)}</Text>
                    </View>
                    <Text style={styles.muted}>{METRIC_TEXT[k].hint}</Text>
                  </View>
                ))}
              </View>
            </Rise>
            <View style={styles.events}>
              {[
                ...(result.events.plantDown != null ? [{ name: tr('最后一步落地'), f: result.events.plantDown }] : []),
                { name: tr('起跳'), f: result.events.takeoff },
                ...(result.events.landing != null ? [{ name: tr('落地'), f: result.events.landing }] : []),
              ].map((e) => (
                <Chip key={e.name} label={`${e.name} #${e.f}`} selected={frame === e.f} onPress={() => show(e.f)} />
              ))}
            </View>
            {shownFlags(result.flags).map((f) => (
              <Text key={f} style={styles.warn}>
                {flagText(f, result.flags)}
              </Text>
            ))}
          </>
        )}
      </ScrollView>

      <View style={styles.footer}>
        {phase.name === 'setup' && !recordOnly && <Button label={startLabel} onPress={analyse} disabled={!ready} />}
        {attempt && phase.name === 'setup' && !recordOnly && <Button label={tr('不分析，直接记结果')} variant="ghost" onPress={() => setRecordOnly(true)} />}
        {attempt && (result || phase.name === 'failed' || recordOnly) ? (
          <>
            <Text style={styles.ask}>{result && !recordOnly ? tr('这次结果怎样？点一下就保存') : tr('没测弹跳高度，录像和结果照样保存')}</Text>
            <OutcomeButtons onPick={saveAttempt} disabled={saving} height={64} />
          </>
        ) : (
          result && <Button label={tr('保存')} onPress={save} busy={saving} />
        )}
        {(result || phase.name === 'failed' || recordOnly) && (
          <Button
            label={tr('重新点选')}
            variant="secondary"
            onPress={() => {
              if (phase.name === 'failed' && phase.problem === 'error') setReaderRun((n) => n + 1);
              setRecordOnly(false);
              setPhase({ name: 'setup' });
            }}
          />
        )}
      </View>
    </SafeAreaView>
  );
}

function Summary({ result, fps, reach }: { result: TechniqueResult; fps: number; reach: number | null }) {
  const cells = (['vz', 'angle', 'approach'] as const).filter((k) => result.metrics[k]);
  const height = result.metrics.vz ? jumpHeightCm(result.metrics.vz) : null;
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{tr('{style} · {fps} 帧/秒', { style: styleText(result.style), fps })}</Text>
      <View style={styles.cells}>
        {cells.map((k, i) => {
          const m = result.metrics[k]!;
          const t = METRIC_TEXT[k];
          return (
            <View key={k} style={styles.cell}>
              <Text style={styles.muted}>{t.name}</Text>
              <Text style={[styles.cellValue, i === 0 && { color: colors.accent }, m.status !== 'ok' && { color: colors.textMuted }]}>
                {decimal(m.value, t.decimals)}
                <Text style={styles.unit}> {t.unit}</Text>
              </Text>
              <Text style={styles.muted}>
                ± {formatError(k, m.error)}
                {m.status !== 'ok' ? tr(' 不够准') : ''}
              </Text>
            </View>
          );
        })}
      </View>
      {height && (
        <View accessibilityLabel={tr('弹跳高度')} style={styles.height}>
          <Text style={styles.metricName}>
            {tr('弹跳高度')} <Text style={[styles.metricValue, height.status !== 'ok' && { color: colors.textMuted }]}>{formatJumpHeight(height)}</Text>
          </Text>
          <Text style={styles.muted}>{tr('离地后重心升高多少：起跳垂直速度² ÷ 2g，不是摸高')}</Text>
        </View>
      )}
      <Text style={styles.reach}>{reach != null ? tr('今天助跑摸高 {reach} cm', { reach: decimal(reach, APPROACH_TOUCH.decimals) }) : tr('今天还没测助跑摸高')}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
  video: { width: '100%', borderRadius: radius.card, overflow: 'hidden', backgroundColor: '#000' },
  target: { position: 'absolute', width: 36, height: 36, borderRadius: 18, borderWidth: 2, backgroundColor: 'rgba(35,64,200,0.15)' },
  line: { position: 'absolute', width: 2, height: 30 },
  lineText: { position: 'absolute', top: -18, left: -16, color: '#FFFFFF', fontSize: 10, fontWeight: '700', paddingHorizontal: 4, paddingVertical: 1, borderRadius: 4, overflow: 'hidden' },
  cross: { position: 'absolute', width: 28, height: 28, borderRadius: 14, borderWidth: 1.5, borderColor: '#FFFFFF' },
  badge: { position: 'absolute', left: 10, top: 10, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10, backgroundColor: 'rgba(23,19,14,0.8)', alignItems: 'center' },
  badgeText: { color: '#FFFFFF', fontFamily: fonts.numeric, fontSize: 16 },
  badgeTime: { color: 'rgba(255,255,255,0.7)', fontFamily: fonts.numeric, fontSize: 12 },
  steps: { flexDirection: 'row', gap: 8 },
  lead: { color: colors.textSoft, fontSize: 13, lineHeight: 19 },
  fpsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  muted: { color: colors.textMuted, fontSize: 12, lineHeight: 18 },
  warn: { color: colors.warn, fontSize: 12, lineHeight: 18 },
  card: { backgroundColor: colors.surface, borderRadius: radius.card, padding: 14, gap: 10 },
  cardTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  cells: { flexDirection: 'row', justifyContent: 'space-around' },
  cell: { alignItems: 'center', gap: 2 },
  cellValue: { color: colors.text, fontFamily: fonts.numericBold, fontSize: 32 },
  unit: { color: colors.textMuted, fontSize: 13 },
  reach: { color: colors.rim, fontSize: 13, fontWeight: '700', textAlign: 'center' },
  metricRow: { gap: 2 },
  metricHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  metricName: { color: colors.text, fontSize: 14, fontWeight: '600' },
  metricValue: { color: colors.text, fontFamily: fonts.numeric, fontSize: 17 },
  events: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  footer: { paddingHorizontal: 16, paddingTop: 8, gap: 6 },
  height: { alignItems: 'center', gap: 2 },
  ask: { color: colors.textSoft, fontSize: 13, textAlign: 'center' },
});
