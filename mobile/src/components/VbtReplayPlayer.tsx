import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { PulseProgress } from '@/components/PulseProgress';
import { Button, Chip } from '@/components/ui';
import type { BarOverlay } from '@/domain/barPath';
import type { MetricDef } from '@/domain/metrics';
import { tr } from '@/i18n';
import { stageForGrabbing, unstage } from '@/media/frameGrabber';
import { saveVideoToGallery } from '@/media/gallery';
import { scriptJson } from '@/media/scriptJson';
import { vbtReplayConfig } from '@/media/vbtReplayConfig';
import { vbtReplayHtml } from '@/media/vbtReplayHtml';
import { colors, radius } from '@/theme';

type Web = WebView<Record<never, never>>;

/** Room kept free on disk while exporting a video so iOS append never crashes on a full phone. */
const RESERVE_BYTES = 50e6;
/** Circuit breaker: stop reloading after this many WebView crashes to avoid infinite reload loops. */
const MAX_RELOADS = 2;

type Msg =
  | { type: 'ready' }
  | { type: 'progress'; done: number; total: number }
  | { type: 'file'; mime: string; part: number; parts: number; data: string; totalBytes?: number }
  | { type: 'cancelled' }
  | { type: 'unsupported' }
  | { type: 'error'; message: string };

export type ExportOutcome = { ok: true } | { ok: false; problem: string };

export type VbtReplayHandle = {
  exportVideo: (target: 'gallery' | 'share') => Promise<ExportOutcome>;
  cancelExport: () => void;
};

type Props = {
  uri: string;
  def: MetricDef;
  loadKg: number;
  fileFps: number;
  date: string;
  overlay: BarOverlay;
  height?: number;
  showExportButtons?: boolean;
  style?: StyleProp<ViewStyle>;
};

/**
 * Interactive 2D bar-trajectory and velocity video player + exporter (Metric-VBT style).
 * Plays at 1x real speed by default (with 0.5x toggle) and exports either silently to the system photo library
 * (for auto-export on save or one-tap gallery save) or via the native share sheet.
 */
export const VbtReplayPlayer = forwardRef<VbtReplayHandle, Props>(function VbtReplayPlayer(
  { uri, def, loadKg, fileFps, date, overlay, height = 380, showExportButtons = true, style },
  ref,
) {
  const web = useRef<Web>(null);
  const file = useRef<File | null>(null);
  const pendingExport = useRef<{ target: 'gallery' | 'share'; resolve: (r: ExportOutcome) => void } | null>(null);
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const exportFailed = useRef(false);
  const reloadCountRef = useRef(0);
  const pageReady = useRef(false);
  const [stage, setStage] = useState<{ page: string; dir: string } | null>(null);
  const [crashedOut, setCrashedOut] = useState(false);
  const [speed, setSpeed] = useState<1 | 0.5>(1);
  const [state, setState] = useState<
    | { name: 'loading' | 'ready' | 'saving' }
    | { name: 'exporting'; done: number; total: number }
    | { name: 'saved'; text: string }
    | { name: 'problem'; text: string; retry?: boolean }
  >({ name: 'loading' });

  const config = useMemo(
    () =>
      vbtReplayConfig({
        def,
        loadKg,
        video: '',
        fileFps,
        date,
        overlay,
        colors: { accent: colors.accent, rim: colors.rim, good: colors.good, warn: colors.warn, bg: colors.bg },
      }),
    [def, loadKg, fileFps, date, overlay],
  );
  const configRef = useRef(config);
  configRef.current = config;
  const stagedConfigRef = useRef<typeof config | null>(null);

  const call = (js: string) => web.current?.injectJavaScript(`${js}; true;`);

  // Stage the clip once per `uri`; overlay/load/date updates are pushed incrementally via injectJavaScript.
  useEffect(() => {
    let gone = false;
    let dir: string | null = null;
    pageReady.current = false;
    reloadCountRef.current = 0;
    setCrashedOut(false);
    setState({ name: 'loading' });
    setStage(null);
    const initialConfig = configRef.current;
    stagedConfigRef.current = initialConfig;
    stageForGrabbing(uri, (video) => vbtReplayHtml({ ...initialConfig, video }))
      .then((s) => {
        if (gone) return unstage(s.dir);
        dir = s.dir;
        setStage(s);
      })
      .catch((e) => {
        console.error('stageForGrabbing failed for VBT replay:', e);
        if (!gone) setState({ name: 'problem', text: tr('视频文件不存在或打不开') });
      });
    return () => {
      gone = true;
      if (dir) unstage(dir);
    };
  }, [uri]);

  useEffect(() => {
    if (!pageReady.current || stagedConfigRef.current === config) return;
    stagedConfigRef.current = config;
    const { video: _unused, ...patch } = config;
    call(`window.vbtReplay?.updateConfig(${scriptJson(patch)})`);
  }, [config]);

  function dropFile() {
    try {
      file.current?.delete();
    } catch {
      // File may already be cleaned up.
    }
    file.current = null;
  }

  function settlePending(out: ExportOutcome) {
    const p = pendingExport.current;
    pendingExport.current = null;
    p?.resolve(out);
  }

  function startExport(target: 'gallery' | 'share'): Promise<ExportOutcome> {
    if (state.name === 'loading') {
      return Promise.resolve({ ok: false, problem: tr('视频还在加载，稍等再导出') });
    }
    if (crashedOut) {
      // i18n-ignore
      return Promise.resolve({ ok: false, problem: tr('轨迹回放页面反复中断，请稍后重试。') });
    }
    if (pendingExport.current) {
      return Promise.resolve({ ok: false, problem: tr('正在导出中…') });
    }
    const free = Paths.availableDiskSpace;
    if (free != null && free < RESERVE_BYTES) {
      const msg = tr('导出失败：{p}', { p: tr('手机存储空间不够了') });
      setState({ name: 'problem', text: msg, retry: true });
      return Promise.resolve({ ok: false, problem: msg });
    }
    exportFailed.current = false;
    setState({ name: 'exporting', done: 0, total: 1 });
    return new Promise<ExportOutcome>((resolve) => {
      pendingExport.current = { target, resolve };
      call(`window.vbtReplay.exportVideo(${speed})`);
    });
  }

  function cancelExport() {
    exportFailed.current = true;
    call('window.vbtReplay.cancel()');
    dropFile();
    settlePending({ ok: false, problem: tr('已取消导出') });
    setState({ name: 'ready' });
  }

  useImperativeHandle(ref, () => ({
    exportVideo: startExport,
    cancelExport,
  }));

  function died() {
    const exporting = state.name === 'exporting' || pendingExport.current != null;
    pageReady.current = false;
    exportFailed.current = true;
    dropFile();
    if (reloadCountRef.current >= MAX_RELOADS) {
      // i18n-ignore
      const msg = tr('轨迹回放页面反复中断，请稍后重试。');
      setCrashedOut(true);
      settlePending({ ok: false, problem: msg });
      setState({ name: 'problem', text: msg });
      return;
    }
    reloadCountRef.current += 1;
    const msg = tr('导出中断：手机把回放页面关掉了，页面重新加载后可以再导出一次。');
    settlePending({ ok: false, problem: msg });
    setState(exporting ? { name: 'problem', text: msg, retry: true } : { name: 'loading' });
    web.current?.reload();
  }

  function onMessage(e: WebViewMessageEvent): Promise<void> | void {
    let m: Msg;
    try {
      m = JSON.parse(e.nativeEvent.data);
    } catch {
      return;
    }
    if (m.type === 'ready') {
      pageReady.current = true;
      setState({ name: 'ready' });
      if (stagedConfigRef.current !== configRef.current) {
        stagedConfigRef.current = configRef.current;
        const { video: _unused, ...patch } = configRef.current;
        call(`window.vbtReplay?.updateConfig(${scriptJson(patch)})`);
        return;
      }
      call(`window.vbtReplay.play(${speed})`);
      return;
    }
    if (m.type === 'progress') {
      setState({ name: 'exporting', done: m.done, total: m.total });
      return;
    }
    if (m.type === 'cancelled') {
      settlePending({ ok: false, problem: tr('已取消导出') });
      setState({ name: 'ready' });
      return;
    }
    if (m.type === 'unsupported') {
      const msg = tr('这台手机的系统录不了这个画面。可以点「再放一次」，用系统录屏录下来。');
      settlePending({ ok: false, problem: msg });
      setState({ name: 'problem', text: msg });
      return;
    }
    if (m.type === 'error') {
      const msg = tr('出错了：{message}', { message: m.message });
      settlePending({ ok: false, problem: msg });
      setState({ name: 'problem', text: msg, retry: true });
      return;
    }

    const partMsg = m;
    // Serialize all async File.write() + share/gallery calls so chunks never race or get deleted before flushing.
    const nextTask = writeQueue.current.then(async () => {
      if (partMsg.part === 0) exportFailed.current = false;
      if (exportFailed.current) {
        call(`window.vbtReplay?.ack(${partMsg.part}, false)`);
        return;
      }
      const mp4 = partMsg.mime.includes('mp4');
      try {
        const free = Paths.availableDiskSpace;
        const needed = partMsg.part === 0 && partMsg.totalBytes != null ? partMsg.totalBytes : Math.ceil(partMsg.data.length * 0.75);
        if (free != null && free < needed + RESERVE_BYTES) {
          throw new Error(tr('手机存储空间不够了'));
        }
        if (partMsg.part === 0) {
          file.current = new File(Paths.cache, `jump-attack-vbt-${def.code}-${Date.now()}.${mp4 ? 'mp4' : 'webm'}`);
          file.current.create({ overwrite: true });
        }
        if (!file.current) {
          call(`window.vbtReplay?.ack(${partMsg.part}, false)`);
          return;
        }
        await file.current.write(partMsg.data, partMsg.part === 0 ? { encoding: 'base64' } : { encoding: 'base64', append: true });
        call(`window.vbtReplay?.ack(${partMsg.part}, true)`);
      } catch (err) {
        exportFailed.current = true;
        dropFile();
        call(`window.vbtReplay?.ack(${partMsg.part}, false)`);
        const msg = tr('导出失败：{p}', { p: err instanceof Error ? err.message : String(err) });
        settlePending({ ok: false, problem: msg });
        setState({ name: 'problem', text: msg, retry: true });
        return;
      }
      if (partMsg.part < partMsg.parts - 1) return;

      const target = pendingExport.current?.target ?? 'gallery';
      setState({ name: 'saving' });
      try {
        if (target === 'gallery') {
          const saved = await saveVideoToGallery(file.current.uri);
          if (!saved.ok) {
            settlePending(saved);
            setState({ name: 'problem', text: saved.problem, retry: true });
            return;
          }
          settlePending({ ok: true });
          setState({ name: 'saved', text: tr('已保存到系统相册') });
        } else {
          await Sharing.shareAsync(file.current.uri, {
            mimeType: mp4 ? 'video/mp4' : 'video/webm',
            UTI: mp4 ? 'public.mpeg-4' : 'org.webmproject.webm',
            dialogTitle: tr('保存或分享视频'),
          });
          settlePending({ ok: true });
          setState({ name: 'ready' });
        }
      } catch (err) {
        const msg = tr('分享失败：{p}', { p: err instanceof Error ? err.message : String(err) });
        settlePending({ ok: false, problem: msg });
        setState({ name: 'problem', text: msg, retry: true });
      } finally {
        dropFile();
      }
    });
    writeQueue.current = nextTask.catch((err) => {
      console.error('VBT export write queue error:', err);
    });
    return nextTask;
  }

  function pickSpeed(next: 1 | 0.5) {
    setSpeed(next);
    if (state.name === 'ready' || state.name === 'saved') call(`window.vbtReplay.play(${next})`);
  }

  const exporting = state.name === 'exporting' || state.name === 'saving';
  const canExport = !crashedOut && (state.name === 'ready' || state.name === 'saved' || (state.name === 'problem' && state.retry === true));

  return (
    <View style={[styles.wrap, style]}>
      <View style={[styles.stage, { height }]}>
        {stage && !crashedOut ? (
          <WebView<Record<never, never>>
            ref={web}
            source={{ uri: stage.page }}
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
            onError={() => setState({ name: 'problem', text: tr('视频打不开') })}
            onContentProcessDidTerminate={died}
            onRenderProcessGone={died}
            style={{ backgroundColor: '#000' }}
          />
        ) : (
          <View style={styles.placeholder}>
            <Text style={styles.placeholderText}>{state.name === 'problem' ? state.text : tr('正在准备轨迹回放…')}</Text>
          </View>
        )}
      </View>

      <View style={styles.controls}>
        <View style={styles.speedRow}>
          <Chip label={tr('1x 原速')} selected={speed === 1} onPress={() => pickSpeed(1)} />
          <Chip label={tr('0.5x 慢放')} selected={speed === 0.5} onPress={() => pickSpeed(0.5)} />
          <Button label={tr('再放一次')} variant="secondary" onPress={() => call(`window.vbtReplay.play(${speed})`)} disabled={state.name === 'loading' || exporting} style={styles.smallBtn} />
        </View>

        {state.name === 'exporting' && <PulseProgress progress={state.done / Math.max(1, state.total)} label={tr('正在导出轨迹视频…')} />}
        {state.name === 'saving' && <Text style={styles.info}>{tr('正在写入相册…')}</Text>}
        {state.name === 'saved' && <Text style={styles.ok}>{state.text}</Text>}
        {state.name === 'problem' && <Text style={styles.problem}>{state.text}</Text>}

        {showExportButtons && (
          <View style={styles.exportRow}>
            <Button label={tr('存到相册')} variant="secondary" onPress={() => void startExport('gallery')} disabled={!canExport} busy={exporting} style={{ flex: 1 }} />
            <Button label={tr('分享视频')} variant="ghost" onPress={() => void startExport('share')} disabled={!canExport} style={{ flex: 1 }} />
          </View>
        )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  stage: { borderRadius: radius.card, overflow: 'hidden', backgroundColor: '#000' },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  placeholderText: { color: 'rgba(255,255,255,0.75)', fontSize: 13, textAlign: 'center' },
  controls: { gap: 8 },
  speedRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  smallBtn: { minHeight: 36, paddingHorizontal: 14, paddingVertical: 6, marginLeft: 'auto' },
  exportRow: { flexDirection: 'row', gap: 8, alignItems: 'stretch' },
  info: { color: colors.textMuted, fontSize: 13, textAlign: 'center' },
  ok: { color: colors.good, fontSize: 13, textAlign: 'center', fontWeight: '600' },
  problem: { color: colors.warn, fontSize: 13, lineHeight: 19 },
});
