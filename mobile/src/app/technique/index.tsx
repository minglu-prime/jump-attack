import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '@/components/Icon';
import { nextLayout, Rise, Turn } from '@/components/motion';
import { PulseProgress } from '@/components/PulseProgress';
import { Button } from '@/components/ui';
import { newSessionId } from '@/db/repo';
import { deleteTechniqueTake, listTechniqueTakes, reachByDay, techniqueVideoUris, type TechniqueTake } from '@/db/technique';
import { shortDate, toISODate } from '@/domain/dates';
import { APPROACH_TOUCH } from '@/domain/metrics';
import type { MetricKey } from '@/domain/technique';
import { flagText, formatMeasured, METRIC_ORDER, METRIC_TEXT, shownFlags } from '@/domain/techniqueText';
import { decimal, localized, tr } from '@/i18n';
import { clearPoseRuns, downloadPoseLib, POSE_DOWNLOAD_BYTES, poseLibReady } from '@/media/poseLib';
import { pruneTakes } from '@/media/takes';
import { useAthlete } from '@/state/athlete';
import { bumpDbVersion } from '@/state/dbCache';
import { useSyncEpoch } from '@/state/sync';
import { useAsyncLoad } from '@/state/useAsyncLoad';
import { colors, fonts, radius } from '@/theme';

/** What a take's card shows before it is opened. */
const HEADLINE: MetricKey[] = ['angle', 'approach', 'plant'];

const GUIDE = localized([
  '手机横放在三脚架上，放在助跑线侧面 7–10 米，镜头高约 1 米，对着起跳点。',
  '地上贴两条胶带：一条在起跳点，一条往回 3 米（量助跑速度用）。',
  '起跳脚那一侧对着手机；衣服颜色和背景要分得开，光线要够。',
  '最准的是 iPhone 慢动作（240 帧）拍完再导入；App 里直接拍最多 60 帧，触地时间测不准。',
]);

const MODEL_MB = Math.round(POSE_DOWNLOAD_BYTES / 1e6);
const EMPTY_TAKES: TechniqueTake[] = [];
const EMPTY_REACH: Record<string, number> = {};

function when(at: string): string {
  const d = new Date(at);
  return `${shortDate(toISODate(d))} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function styleText(s: TechniqueTake['style']): string {
  return s.kind === 'two' ? tr('双脚起跳') : tr('单脚起跳（{p}脚）', { p: s.foot === 'left' ? tr('左') : tr('右') });
}

type TechniqueData = { takes: TechniqueTake[]; reach: Record<string, number> };

/**
 * Run-up take-off technique from a side-on video: film it here with the setup checks, or import a slow-motion clip.
 * Every saved take is listed with the run-up touch of its day. It measures and shows only: the dunk diagnosis doesn't
 * use it until real footage has confirmed its errors.
 */
export default function Technique() {
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const syncEpoch = useSyncEpoch();
  const [ready, setReady] = useState(() => poseLibReady());
  const [download, setDownload] = useState<number | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    // Folders a reading page left when the app was closed mid-analysis.
    clearPoseRuns();
    // Films of takes never saved (the screen was left) or since deleted.
    techniqueVideoUris(db)
      .then((uris) => pruneTakes(uris))
      .catch((e) => console.warn('Could not prune take videos:', e));
    return () => abort.current?.abort();
  }, [db]);

  const athleteId = current?.id;
  const load = useCallback(async (): Promise<TechniqueData> => {
    const aid = athleteId!;
    const [takes, reach] = await Promise.all([listTechniqueTakes(db, aid), reachByDay(db, aid)]);
    return { takes, reach };
  }, [db, athleteId]);

  const { data, reload } = useAsyncLoad<TechniqueData>({
    enabled: athleteId != null,
    scopeKey: athleteId ?? null,
    cacheKey: athleteId != null ? `technique:${athleteId}` : null,
    db,
    syncEpoch,
    load,
  });

  const takes = data?.takes ?? EMPTY_TAKES;
  const reach = data?.reach ?? EMPTY_REACH;

  async function getModel() {
    const ctl = new AbortController();
    abort.current = ctl;
    setFailed(null);
    setDownload(0);
    try {
      await downloadPoseLib(setDownload, ctl.signal);
      setReady(poseLibReady());
    } catch (e) {
      if (!ctl.signal.aborted) setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setDownload(null);
    }
  }

  async function importClip() {
    try {
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['videos'],
        // Keep the original high-frame-rate file instead of a re-encoded copy.
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
      });
      if (res.canceled || !res.assets[0]) return;
      router.push({ pathname: '/technique/analyse', params: { uri: res.assets[0].uri, fps: '0', source: 'import', session: newSessionId() } });
    } catch (e) {
      console.error('Could not pick video:', e);
      Alert.alert(tr('出错了'), String(e));
    }
  }

  const remove = useCallback(
    (t: TechniqueTake) => {
      Alert.alert(tr('删除这条记录？'), t.videoUri ? tr('这次在 App 里拍的录像也会一起删掉。') : undefined, [
        { text: tr('取消'), style: 'cancel' },
        {
          text: tr('删除'),
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteTechniqueTake(db, t.id);
              bumpDbVersion(db);
              setOpen(null);
              reload();
              pruneTakes(await techniqueVideoUris(db));
            } catch (e) {
              console.error('Could not delete technique take:', e);
              Alert.alert(tr('没删掉'), String(e));
            }
          },
        },
      ]);
    },
    [db, reload],
  );

  const renderItem = useCallback(
    ({ item: t, index: i }: { item: TechniqueTake; index: number }) => {
      const vz = t.metrics.vz;
      const dayReach = reach[toISODate(new Date(t.at))];
      const expanded = open === t.id;
      return (
        <Rise index={i}>
          <View style={styles.card}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={tr('展开第 {i} 条', { i: i + 1 })}
              onPress={() => {
                nextLayout();
                setOpen(expanded ? null : t.id);
              }}
              style={{ gap: 6 }}
            >
              <View style={styles.takeHead}>
                <Text style={styles.muted}>{tr('{at} · {p} · {captureFps} 帧', { at: when(t.at), p: t.source === 'camera' ? tr('App 拍摄') : tr('导入'), captureFps: t.captureFps })}</Text>
                <Turn open={expanded} turned={90}>
                  <Icon name="chevronRight" size={16} color={colors.textMuted} />
                </Turn>
              </View>
              <Text style={styles.cardTitle}>{styleText(t.style)}</Text>
              {vz && (
                <Text style={[styles.main, vz.status !== 'ok' && { color: colors.textMuted }]}>
                  {METRIC_TEXT.vz.name} {formatMeasured('vz', vz)}
                </Text>
              )}
              {HEADLINE.filter((k) => t.metrics[k]).map((k) => (
                <Text key={k} style={styles.line}>
                  {METRIC_TEXT[k].name} {formatMeasured(k, t.metrics[k]!)}
                </Text>
              ))}
              <Text style={styles.reach}>{dayReach != null ? tr('当天助跑摸高 {dayReach} cm', { dayReach: decimal(dayReach, APPROACH_TOUCH.decimals) }) : tr('当天没测助跑摸高')}</Text>
            </Pressable>
            {expanded && (
              <View style={{ gap: 6 }}>
                {METRIC_ORDER.filter((k) => k !== 'vz' && !HEADLINE.includes(k) && t.metrics[k]).map((k) => (
                  <Text key={k} style={styles.line}>
                    {METRIC_TEXT[k].name} {formatMeasured(k, t.metrics[k]!)}
                  </Text>
                ))}
                {shownFlags(t.flags).map((f) => (
                  <Text key={f} style={styles.warn}>
                    {flagText(f, t.flags)}
                  </Text>
                ))}
                <Button label={tr('删除这条记录')} variant="secondary" onPress={() => remove(t)} />
              </View>
            )}
          </View>
        </Rise>
      );
    },
    [reach, open, remove],
  );

  const header = (
    <View style={styles.header}>
      <Text style={styles.lead}>{tr('从侧面拍一次助跑起跳，测起跳垂直速度、起跳角度、助跑速度、最后一步触地时间和步长。只测量和显示，不下诊断；每个数都带误差，测不准的会标出来。')}</Text>

      {!ready && (
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{tr('先下载骨架识别模型')}</Text>
          <Text style={styles.muted}>{tr('第一次用要下载约 {MODEL_MB} MB，存在手机上，以后没网也能用。视频只在手机上分析，不上传。', { MODEL_MB })}</Text>
          {download != null ? (
            <PulseProgress progress={download} label={tr('正在下载 {download}%', { download: Math.round(download * 100) })} />
          ) : (
            <Button label={tr('下载模型')} onPress={getModel} />
          )}
          {failed && <Text style={styles.warn}>{tr('下载失败：{failed}', { failed })}</Text>}
        </View>
      )}

      <Button label={tr('现场拍摄')} onPress={() => router.push({ pathname: '/technique/camera', params: { session: newSessionId() } })} disabled={!ready} />
      <Button label={tr('导入慢动作视频')} variant="secondary" onPress={importClip} disabled={!ready} />

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{tr('怎么拍')}</Text>
        {GUIDE.map((g, i) => (
          <View key={i} style={styles.guideRow}>
            <Text style={styles.guideNo}>{i + 1}</Text>
            <Text style={styles.guideText}>{g}</Text>
          </View>
        ))}
      </View>

      {takes.length > 0 && <Text style={styles.heading}>{tr('记录')}</Text>}
    </View>
  );

  return (
    <FlatList
      data={takes}
      keyExtractor={(t) => String(t.id)}
      renderItem={renderItem}
      ListHeaderComponent={header}
      contentContainerStyle={styles.content}
      initialNumToRender={10}
      windowSize={7}
    />
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, paddingTop: 8, gap: 12 },
  header: { gap: 12 },
  lead: { color: colors.textSoft, fontSize: 13, lineHeight: 20 },
  heading: { color: colors.text, fontSize: 15, fontWeight: '700', paddingTop: 8, paddingHorizontal: 4 },
  card: { backgroundColor: colors.surface, borderRadius: radius.card, padding: 16, gap: 8 },
  cardTitle: { color: colors.text, fontSize: 15, fontWeight: '700' },
  muted: { color: colors.textMuted, fontSize: 12, lineHeight: 18 },
  warn: { color: colors.warn, fontSize: 12, lineHeight: 18 },
  guideRow: { flexDirection: 'row', gap: 10 },
  guideNo: { color: colors.accent, fontFamily: fonts.numericBold, fontSize: 18, width: 14 },
  guideText: { flex: 1, color: colors.textSoft, fontSize: 13, lineHeight: 19 },
  takeHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  main: { color: colors.accent, fontSize: 17, fontWeight: '700', fontVariant: ['tabular-nums'] },
  line: { color: colors.text, fontSize: 13, lineHeight: 19 },
  reach: { color: colors.rim, fontSize: 13, fontWeight: '700' },
});
