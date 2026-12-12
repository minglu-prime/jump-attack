import { useEventListener } from 'expo';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useVideoPlayer } from 'expo-video';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { BarPathChart } from '@/components/BarPathChart';
import CaptureStart from '@/components/capture/CaptureStart';
import { captureGuide } from '@/components/capture/guides';
import { Button, Card, Chip, Empty } from '@/components/ui';
import { VbtReplayPlayer, type VbtReplayHandle } from '@/components/VbtReplayPlayer';
import { logSet } from '@/db/training';
import { addVbtSet } from '@/db/vbt';
import {
  analyseBarPath,
  buildBarOverlay,
  countsByDefault,
  packTrack,
  PLATE_CM,
  PLATE_CM_RANGE,
  PLATE_SIZES_CM,
  REP_FLAG_REASONS,
  trackedSet,
  trackTimeScale,
  trackWarnings,
  validPlateCm,
  type BarAnalysis,
  type TrackSample,
} from '@/domain/barPath';
import { toISODate } from '@/domain/dates';
import { parseNumber } from '@/domain/entry';
import { roundTo } from '@/domain/interval';
import { getCategory, getMetric } from '@/domain/metrics';
import { STOP_LOSS, zoneOf } from '@/domain/vbt';
import { decimal, tr } from '@/i18n';
import { barTrackerHtml } from '@/media/barTrackerHtml';
import { probeFrameRate } from '@/media/frameRate';
import { isWeb } from '@/media/runtime';
import { persistVideo, stageForTracking } from '@/media/videos';
import { useAthlete } from '@/state/athlete';
import { getAutoExportVbt, getLastPlateCm, setAutoExportVbt, setLastPlateCm } from '@/state/vbtPrefs';
import { colors, fonts, radius, text } from '@/theme';

const COLOR = getCategory('vbt').color;
// The library's class defaults its extra-props parameter to `undefined`, which leaves no props at all under React 19's types.
type Web = WebView<Record<never, never>>;
/** Slow-motion capture rates offered when the file itself is a normal-speed export. */
const SLOW_MO = [120, 240];
/** Circuit breaker: stop reloading after this many crashes to avoid infinite reload loops. */
const MAX_RELOADS = 2;

type Tracked = { samples: TrackSample[]; diameter: number; lost: boolean; analysis: BarAnalysis };
type Message =
  | { type: 'ready'; duration: number; width: number; height: number }
  | { type: 'detecting' }
  | { type: 'detected'; found: boolean; circle?: { x: number; y: number; r: number } | null }
  | { type: 'progress'; done: number }
  | { type: 'done'; samples: [number, number, number, number][]; diameter: number; lost: boolean }
  | { type: 'error'; message: string };

/**
 * Measures a VBT set from video: automatically locates the moving barbell plate and tracks every frame,
 * previews the 2D bar trajectory and live speed overlay, and optionally exports the annotated video on save.
 * Falls back to manual circle placement whenever automatic detection is unsure or the athlete wants to adjust it.
 */
export default function TrackSet() {
  const params = useLocalSearchParams<{
    lift: string;
    session: string;
    load: string;
    uri?: string;
    fps?: string;
    workoutId?: string;
    exerciseCode?: string;
    setNo?: string;
    targetReps?: string;
    targetRpe?: string;
    warmup?: string;
  }>();
  const { lift, session, load } = params;
  const def = getMetric(lift);
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const web = useRef<Web>(null);
  const replayRef = useRef<VbtReplayHandle>(null);
  const { height: screenH } = useWindowDimensions();

  const [uri, setUri] = useState<string | null>(params.uri ?? null);
  const filmed = uri != null && uri === params.uri;
  const filmedFps = filmed ? Number(params.fps) || 0 : 0;
  const [detectedFps, setDetectedFps] = useState<number | null>(null);
  const [stage, setStage] = useState<{ page: string; dir: string } | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [autoFailed, setAutoFailed] = useState(false);
  const [autoLocked, setAutoLocked] = useState(false);
  const [ready, setReady] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [tracked, setTracked] = useState<Tracked | null>(null);
  const [slowMo, setSlowMo] = useState<number | null>(null);
  const [plateCm, setPlateCm] = useState<number>(PLATE_CM);
  const [customPlate, setCustomPlate] = useState('');
  const [autoExport, setAutoExport] = useState(false);
  /** Whether each rep of the analysis counts; reset whenever the reps are found again. */
  const [included, setIncluded] = useState<boolean[]>([]);
  const [saving, setSaving] = useState(false);
  const [exportingOnSave, setExportingOnSave] = useState(false);
  const [webError, setWebError] = useState<string | null>(null);
  const [savedWaitingExport, setSavedWaitingExport] = useState(false);
  const savedOnExport = useRef(false);
  const savingRef = useRef(false);
  const reloadCountRef = useRef(0);

  // Load saved athlete preferences (last plate size & auto-export toggle).
  useEffect(() => {
    let alive = true;
    Promise.all([getLastPlateCm(), getAutoExportVbt()])
      .then(([cm, auto]) => {
        if (!alive) return;
        setPlateCm(cm);
        setAutoExport(auto);
        if (!PLATE_SIZES_CM.includes(cm as (typeof PLATE_SIZES_CM)[number])) setCustomPlate(String(cm));
      })
      .catch((e) => console.warn('Could not read VBT preferences:', e));
    return () => {
      alive = false;
    };
  }, []);

  // Probe exact FPS directly from the MP4/MOV container header (<5 ms) so Android clips where
  // expo-video reports frameRate: null never fall back to 30 fps and miscalculate velocity by 2×.
  useEffect(() => {
    if (!uri) return;
    let alive = true;
    probeFrameRate(uri)
      .then((fps) => {
        if (!alive || !fps || fps <= 0) return;
        const rounded = Math.round(fps);
        setDetectedFps((prev) => (prev && prev > 0 ? prev : rounded));
      })
      .catch((e) => console.warn('probeFrameRate failed:', e));
    return () => {
      alive = false;
    };
  }, [uri]);

  // Only to read the clip's frame rate; the WebView does the decoding.
  const player = useVideoPlayer(uri, (p) => {
    p.muted = true;
  });
  useEventListener(player, 'sourceLoad', ({ availableVideoTracks }) => {
    const rate = availableVideoTracks[0]?.frameRate;
    if (rate && rate > 0) {
      setDetectedFps(Math.round(rate));
    } else if (filmedFps > 0) {
      setDetectedFps((prev) => (prev && prev > 0 ? prev : filmedFps));
    }
  });

  // Stage the clip and page once per video + frame rate; switching to manual mode reuses the staged copy.
  useEffect(() => {
    if (!uri) return;
    let gone = false;
    const timer = setTimeout(() => setDetectedFps((f) => f ?? filmedFps), 2500);
    if (detectedFps != null && !stage) {
      stageForTracking(uri, (video) =>
        barTrackerHtml({
          video,
          fps: detectedFps,
          accent: COLOR,
          bg: colors.bg,
          text: colors.text,
          muted: colors.textMuted,
          autoDetect: true,
        }),
      )
        .then((s) => !gone && setStage(s))
        .catch((e) => Alert.alert(tr('视频准备失败'), String(e)));
    }
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [uri, detectedFps, stage, filmedFps]);

  const timeScale = trackTimeScale(detectedFps, slowMo);
  const overlay = useMemo(() => {
    if (!tracked || !tracked.samples.length) return null;
    return buildBarOverlay(tracked.samples, tracked.diameter, tracked.analysis, included, timeScale, plateCm);
  }, [tracked, included, timeScale, plateCm]);

  if (!def) return <Empty title={tr('找不到这个动作')} />;

  const analysis = tracked?.analysis ?? null;
  const set = analysis ? trackedSet(analysis.reps, included) : null;
  const summary = set?.summary ?? null;
  const warnings = analysis ? [...(tracked?.lost ? [tr('中途跟丢了杠铃片，后面的次数没有算进去。')] : []), ...trackWarnings(analysis)] : [];

  /** Finds the reps again (on new tracking, slow-motion rate, or plate diameter) and starts from the default choice of reps. */
  function analyse(t: Omit<Tracked, 'analysis'>, chosenSlowMo: number | null, chosenPlateCm: number) {
    const a = analyseBarPath(t.samples, t.diameter, trackTimeScale(detectedFps, chosenSlowMo), chosenPlateCm);
    savedOnExport.current = false;
    setSavedWaitingExport(false);
    setTracked({ ...t, analysis: a });
    setIncluded(a.reps.map(countsByDefault));
  }

  function chooseSlowMo(f: number | null) {
    setSlowMo(f);
    if (tracked) analyse(tracked, f, plateCm);
  }

  function choosePlateCm(cm: number, fromPreset = true) {
    const valid = validPlateCm(cm);
    setPlateCm(valid);
    if (fromPreset) setCustomPlate('');
    setLastPlateCm(valid).catch((e) => console.warn('Could not save plate size:', e));
    if (tracked) analyse(tracked, slowMo, valid);
  }

  function onCustomPlate(raw: string) {
    setCustomPlate(raw);
    const n = parseNumber(raw);
    if (n != null && n >= PLATE_CM_RANGE[0] && n <= PLATE_CM_RANGE[1]) choosePlateCm(n, false);
  }

  function toggleAutoExport() {
    const next = !autoExport;
    setAutoExport(next);
    setAutoExportVbt(next).catch((e) => console.warn('Could not save auto-export preference:', e));
  }

  async function pick() {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
    });
    if (res.canceled || !res.assets[0]) return;
    reloadCountRef.current = 0;
    savedOnExport.current = false;
    setSavedWaitingExport(false);
    setWebError(null);
    setStage(null);
    setManualMode(false);
    setAutoFailed(false);
    setAutoLocked(false);
    setReady(false);
    setDetecting(false);
    setProgress(null);
    setTracked(null);
    setIncluded([]);
    setSlowMo(null);
    setDetectedFps(null);
    setUri(res.assets[0].uri);
  }

  /** The camera opens in this screen's place and hands the take back to a fresh one. */
  function film() {
    const forward = Object.fromEntries(
      Object.entries({
        lift,
        session,
        load,
        workoutId: params.workoutId,
        exerciseCode: params.exerciseCode,
        setNo: params.setNo,
        targetReps: params.targetReps,
        targetRpe: params.targetRpe,
        warmup: params.warmup,
      }).filter((e): e is [string, string] => e[1] != null),
    );
    router.replace({ pathname: '/measure/camera', params: { to: '/vbt/track', ...forward } });
  }

  function onMessage(e: WebViewMessageEvent) {
    let m: Message;
    try {
      m = JSON.parse(e.nativeEvent.data);
    } catch {
      return;
    }
    if (m.type === 'ready') setReady(true);
    else if (m.type === 'detecting') {
      setDetecting(true);
      setAutoFailed(false);
      setAutoLocked(false);
    } else if (m.type === 'detected') {
      setDetecting(false);
      if (!m.found) {
        setAutoFailed(true);
        setAutoLocked(false);
        setManualMode(true);
      } else {
        setAutoLocked(true);
      }
    } else if (m.type === 'progress') setProgress(m.done);
    else if (m.type === 'error') {
      setDetecting(false);
      setProgress(null);
      Alert.alert(tr('分析不了这段视频'), m.message);
    } else if (m.type === 'done') {
      setDetecting(false);
      setProgress(null);
      const samples = m.samples.map(([t, x, y, c]) => ({ t, x, y, c }));
      analyse({ samples, diameter: m.diameter, lost: m.lost }, slowMo, plateCm);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  }

  function start() {
    setTracked(null);
    setProgress(0);
    web.current?.injectJavaScript(`window.startTrack(${detectedFps ?? 0}); true;`);
  }

  function switchToManual() {
    reloadCountRef.current = 0;
    savedOnExport.current = false;
    setSavedWaitingExport(false);
    setWebError(null);
    const wasMounted = analysis == null && web.current != null;
    setTracked(null);
    setProgress(null);
    setDetecting(false);
    setAutoFailed(false);
    setAutoLocked(false);
    setManualMode(true);
    if (wasMounted) {
      web.current?.injectJavaScript('window.setManualMode && window.setManualMode(); true;');
    } else {
      setReady(false);
    }
  }

  /** The page died (iOS/Android reclaims a WebView's memory) or failed to load: reload up to MAX_RELOADS times, then degrade cleanly. */
  function restartPage() {
    setDetecting(false);
    setProgress(null);
    setReady(false);
    if (reloadCountRef.current >= MAX_RELOADS) {
      // i18n-ignore
      setWebError(tr('页面反复中断，请换一个视频或稍后重试。'));
      return;
    }
    reloadCountRef.current += 1;
    setWebError(null);
    web.current?.reload();
  }

  function retryPage() {
    reloadCountRef.current = 0;
    setWebError(null);
    setReady(false);
    web.current?.reload();
  }

  async function save() {
    if (savingRef.current) return;
    if (!current || !set || !tracked) return;
    savingRef.current = true;
    setSaving(true);
    try {
      // Only persist the video and insert into SQLite once; if a subsequent auto-export fails, retrying only re-runs export.
      if (!savedOnExport.current) {
        const videoUri = uri
          ? await persistVideo(uri, session, 'vbt-videos').catch((e) => {
              console.warn('persistVideo failed:', e);
              return undefined;
            })
          : undefined;
        const bestV = roundTo(set.summary.best, 2);
        const loadKg = Number(load) || 0;
        const fpsUsed = detectedFps && detectedFps > 0 ? detectedFps : 30;
        const track = packTrack({
          samples: tracked.samples,
          diameter: tracked.diameter,
          plateCm,
          timeScale,
          fps: fpsUsed,
          included,
        });
        const trialId = await addVbtSet(db, current.id, session, lift, {
          load: loadKg,
          v: bestV,
          reps: set.kept.length,
          source: 'video',
          romCm: roundTo(set.best.romCm, 1),
          repV: set.kept.map((r) => roundTo(r.mv, 3)),
          repMpv: set.kept.map((r) => roundTo(r.mpv, 3)),
          peakV: roundTo(set.peakV, 2),
          videoUri,
          plateCm,
          track,
        });
        if (params.workoutId && params.exerciseCode && params.setNo) {
          const wId = Number(params.workoutId);
          const sNo = Number(params.setNo);
          const rpe = params.targetRpe ? Number(params.targetRpe) : null;
          if (Number.isFinite(wId) && Number.isFinite(sNo)) {
            await logSet(db, wId, {
              exercise_code: params.exerciseCode,
              set_no: sNo,
              reps: set.kept.length || Number(params.targetReps) || 1,
              load_kg: loadKg,
              rpe: rpe != null && Number.isFinite(rpe) ? rpe : null,
              mean_velocity: bestV,
              trial_id: trialId,
            });
          }
        }
        savedOnExport.current = true;
      }
      if (autoExport && replayRef.current) {
        setExportingOnSave(true);
        const exported = await replayRef.current.exportVideo('gallery');
        setExportingOnSave(false);
        if (!exported.ok) {
          setSavedWaitingExport(true);
          Alert.alert(tr('组数据已保存，视频未导出'), exported.problem);
          return;
        }
      }
      router.back();
    } catch (e) {
      Alert.alert(tr('保存失败'), String(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
      setExportingOnSave(false);
    }
  }

  function skipExportAndReturn() {
    replayRef.current?.cancelExport();
    setExportingOnSave(false);
    if (savedOnExport.current) router.back();
  }

  const title = `${def.name} · ${Number(load) || 0} kg`;

  if (!uri) {
    return (
      <>
        <Stack.Screen options={{ headerShown: false }} />
        <CaptureStart
          title={tr('录制 · {name}', { name: def.name })}
          subtitle={`${Number(load) || 0} kg`}
          guide={captureGuide('vbt')}
          onClose={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          onImport={pick}
          // The app's camera is a web page in a WebView, which the web version has none of.
          onFilm={isWeb ? undefined : film}
        />
      </>
    );
  }

  const busy = detecting || progress != null;
  const loadKg = Number(load) || 0;
  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <Stack.Screen options={{ title, headerShown: true }} />
      {/* Still while the circle is dragged onto the plate, or the drag scrolls the screen instead. */}
      <ScrollView
        contentContainerStyle={styles.content}
        scrollEnabled={analysis != null}
        alwaysBounceVertical={false}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <Text style={text.muted}>
          {analysis
            ? tr('可以点某一次把它去掉（比如起杠、放杠被误算），或直接回放和导出轨迹视频。')
            : autoFailed
              ? tr('没自动认出移动中的杠铃片：手动拖动圆圈套住外侧杠铃片，双指缩放后点「开始分析」。')
              : autoLocked
                ? tr('已自动套住杠铃片并定位到起杠前，确认圈的位置无误点「开始分析」（也可直接拖动微调）。')
                : manualMode
                  ? tr('拖动圆圈套住外侧杠铃片，双指缩放，松手后会自动贴合杠铃片边缘。下面的进度条拖到这一组开始前。')
                  : tr('载入后自动识别移动中的杠铃片并定位到起杠前；确认圆圈套准后点「开始分析」。')}
        </Text>

        {analysis && overlay ? (
          <VbtReplayPlayer
            ref={replayRef}
            uri={uri}
            def={def}
            loadKg={loadKg}
            fileFps={detectedFps && detectedFps > 0 ? detectedFps : 30}
            date={toISODate(new Date())}
            overlay={overlay}
            height={Math.min(440, Math.round(screenH * 0.5))}
          />
        ) : (
          <View style={[styles.web, { height: Math.min(460, Math.round(screenH * 0.55)) }]}>
            {webError ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16, gap: 10 }}>
                <Text style={[styles.warn, { textAlign: 'center' }]}>{webError}</Text>
                <Button label={tr('重试')} variant="secondary" onPress={retryPage} />
              </View>
            ) : stage ? (
              <WebView<Record<never, never>>
                ref={web}
                source={{ uri: manualMode ? `${stage.page}#manual` : stage.page }}
                originWhitelist={['*']}
                allowingReadAccessToURL={stage.dir}
                allowFileAccess
                allowFileAccessFromFileURLs
                allowUniversalAccessFromFileURLs
                allowsInlineMediaPlayback
                mediaPlaybackRequiresUserAction={false}
                scrollEnabled={false}
                bounces={false}
                onMessage={onMessage}
                onContentProcessDidTerminate={restartPage}
                onRenderProcessGone={restartPage}
                onError={restartPage}
                style={{ backgroundColor: colors.bg }}
              />
            ) : (
              <Text style={[text.muted, { textAlign: 'center', marginTop: 40 }]}>{tr('正在准备视频…')}</Text>
            )}
          </View>
        )}

        <View style={styles.plateRow}>
          <Text style={text.caption}>{tr('杠铃片直径')}</Text>
          <View style={styles.plateChoices}>
            {PLATE_SIZES_CM.map((cm) => (
              <Chip key={cm} label={`${cm} cm`} selected={plateCm === cm && customPlate === ''} onPress={() => choosePlateCm(cm)} color={COLOR} />
            ))}
            <TextInput
              value={customPlate}
              onChangeText={onCustomPlate}
              keyboardType="decimal-pad"
              placeholder={tr('自填')}
              placeholderTextColor={colors.textFaint}
              accessibilityLabel={tr('自定义杠铃片直径（cm）')}
              style={styles.plateInput}
            />
          </View>
        </View>

        {!filmed && detectedFps != null && detectedFps > 0 && detectedFps <= 30 && (
          <View style={styles.fpsRow}>
            <Text style={text.caption}>{tr('视频 {detectedFps} fps，用慢动作拍的选拍摄帧率', { detectedFps })}</Text>
            <View style={styles.fpsChips}>
              <Chip label={tr('普通')} selected={slowMo == null} onPress={() => chooseSlowMo(null)} color={COLOR} />
              {SLOW_MO.map((f) => (
                <Chip key={f} label={String(f)} selected={slowMo === f} onPress={() => chooseSlowMo(f)} color={COLOR} />
              ))}
            </View>
          </View>
        )}

        {detecting && <Text style={[text.muted, { textAlign: 'center' }]}>{tr('正在自动识别杠铃片…')}</Text>}
        {progress != null && <Text style={[text.muted, { textAlign: 'center' }]}>{tr('正在逐帧跟踪 {progress}%', { progress: Math.round(progress * 100) })}</Text>}

        {analysis && (
          <Card style={{ gap: 10 }}>
            <BarPathChart path={analysis.path} reps={analysis.reps} included={analysis.reps.map((_, i) => included[i] ?? false)} color={COLOR} />
            {analysis.reps.map((r, i) => {
              const on = included[i] ?? false;
              const n = analysis.reps.slice(0, i + 1).filter((_, j) => included[j]).length;
              const loss = set?.loss[i] ?? 0;
              return (
                <Pressable
                  key={i}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={tr('第 {i} 次，{mv} 米每秒', { i: i + 1, mv: decimal(r.mv, 2) })}
                  onPress={() => setIncluded((inc) => analysis.reps.map((_, j) => (j === i ? !on : (inc[j] ?? false))))}
                  style={[styles.rep, !on && { opacity: 0.4 }]}
                >
                  <Text style={styles.repNo}>{on ? n : '–'}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.repV}>
                      {decimal(r.mv, 2)} <Text style={styles.unit}>m/s</Text>
                    </Text>
                    <Text style={text.caption}>
                      {tr('MPV {mpv} · 峰值 {pv} m/s · 行程 {romCm} cm · {end} ms', {
                        mpv: decimal(r.mpv, 2),
                        pv: decimal(r.pv, 2),
                        romCm: Math.round(r.romCm),
                        end: Math.round((r.end - r.start) * 1000),
                      })}
                    </Text>
                    {r.flags.map((f) => (
                      <Text key={f} style={[text.caption, { color: colors.warn }]}>
                        {REP_FLAG_REASONS[f]}
                      </Text>
                    ))}
                  </View>
                  <Text style={[text.caption, loss >= STOP_LOSS && { color: colors.warn }]}>
                    {on ? (loss >= STOP_LOSS ? tr('慢了 {loss}%', { loss: Math.round(loss * 100) }) : zoneOf(r.mv).name) : tr('已去掉')}
                  </Text>
                </Pressable>
              );
            })}
            {summary && (
              <Text style={text.caption}>
                {tr('记录最快一次 {best} m/s，共 {count} 次{p}。', {
                  best: decimal(summary.best, 2),
                  count: summary.count,
                  p: summary.count > 1 ? tr('，最后一次比最快慢了 {loss}%', { loss: Math.round(summary.loss * 100) }) : '',
                })}
              </Text>
            )}
            {warnings.map((w) => (
              <Text key={w} style={styles.warn}>
                {w}
              </Text>
            ))}
          </Card>
        )}
      </ScrollView>
      <View style={styles.footer}>
        {analysis && summary ? (
          <>
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: autoExport }}
              accessibilityLabel={tr('保存时自动导出视频到相册')}
              onPress={toggleAutoExport}
              style={styles.autoRow}
            >
              <View style={[styles.autoDot, autoExport && styles.autoDotOn]} />
              <Text style={[text.caption, { flex: 1 }]}>{tr('保存时自动导出视频到相册')}</Text>
            </Pressable>
            <Button
              label={
                exportingOnSave
                  ? tr('已保存数据，正在导出视频…')
                  : savedWaitingExport
                    ? tr('导出视频')
                    : tr('保存这一组 · {best} m/s', { best: decimal(summary.best, 2) })
              }
              onPress={save}
              busy={saving}
            />
            {exportingOnSave || savedWaitingExport ? (
              <Button label={tr('跳过导出直接返回')} variant="ghost" onPress={skipExportAndReturn} />
            ) : (
              <Button label={tr('手动微调圆圈重测')} variant="secondary" onPress={switchToManual} />
            )}
          </>
        ) : (
          <>
            <Button label={busy ? tr('分析中…') : tr('开始分析')} onPress={start} disabled={!ready || busy} busy={busy} />
            <Button label={tr('换一个视频')} variant="ghost" onPress={pick} />
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
  web: { height: 460, borderRadius: radius.card, overflow: 'hidden', backgroundColor: colors.bg },
  plateRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  plateChoices: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  plateInput: {
    width: 56,
    height: 32,
    borderRadius: 10,
    backgroundColor: colors.surfaceRaised,
    color: colors.text,
    fontFamily: fonts.numeric,
    fontSize: 15,
    textAlign: 'center',
    paddingHorizontal: 6,
  },
  fpsRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  fpsChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  rep: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.divider },
  repNo: { width: 18, color: colors.textMuted, fontFamily: fonts.numeric, fontSize: 16 },
  repV: { color: COLOR, fontFamily: fonts.numericBold, fontSize: 22 },
  unit: { color: colors.textMuted, fontSize: 12 },
  warn: { color: colors.warn, fontSize: 13, lineHeight: 19 },
  autoRow: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36, paddingVertical: 6 },
  autoDot: { width: 16, height: 16, borderRadius: 8, borderWidth: 1.5, borderColor: colors.border, backgroundColor: 'transparent' },
  autoDotOn: { borderColor: COLOR, backgroundColor: COLOR },
  footer: { paddingHorizontal: 16, paddingTop: 8, gap: 8 },
});
