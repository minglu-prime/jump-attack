import { Stack, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, useWindowDimensions } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Empty, LoadFailed, Loading } from '@/components/ui';
import { VbtReplayPlayer } from '@/components/VbtReplayPlayer';
import { getVbtTrial, type VbtTrialRecord } from '@/db/vbt';
import { analyseBarPath, buildBarOverlay, countsByDefault, unpackTrack } from '@/domain/barPath';
import { toISODate } from '@/domain/dates';
import { getMetric } from '@/domain/metrics';
import { decimal, tr } from '@/i18n';
import { colors, text } from '@/theme';

/**
 * Replays and exports a previously saved VBT set with its 2D bar trajectory and velocity HUD.
 * Opened from the VBT lift log, workout set log, or history detail screen.
 */
export default function VbtReplayScreen() {
  const { trialId } = useLocalSearchParams<{ trialId: string }>();
  const id = Number(trialId);
  const db = useSQLiteContext();
  const { height: screenH } = useWindowDimensions();
  const validId = Number.isFinite(id) && id > 0;
  const [retryKey, setRetryKey] = useState(0);
  const [record, setRecord] = useState<VbtTrialRecord | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!validId) return;
    let alive = true;
    getVbtTrial(db, id).then(
      (r) => {
        if (!alive) return;
        setError(null);
        setRecord(r);
      },
      (e) => {
        if (!alive) return;
        setError(String(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [db, id, validId, retryKey]);

  const effectiveRecord = validId ? record : null;
  const def = effectiveRecord ? getMetric(effectiveRecord.lift) : undefined;
  const unpacked = useMemo(() => (effectiveRecord?.track ? unpackTrack(effectiveRecord.track) : null), [effectiveRecord]);
  const overlay = useMemo(() => {
    if (!unpacked) return null;
    const analysis = analyseBarPath(unpacked.samples, unpacked.diameter, unpacked.timeScale, unpacked.plateCm);
    const inc = unpacked.included.length === analysis.reps.length ? unpacked.included : analysis.reps.map(countsByDefault);
    return buildBarOverlay(unpacked.samples, unpacked.diameter, analysis, inc, unpacked.timeScale, unpacked.plateCm);
  }, [unpacked]);

  if (error) {
    return (
      <SafeAreaView style={styles.screen}>
        <LoadFailed
          title={tr('没加载出这条录像')}
          error={error}
          onRetry={() => {
            setError(null);
            setRecord(undefined);
            setRetryKey((k) => k + 1);
          }}
        />
      </SafeAreaView>
    );
  }
  if (effectiveRecord === undefined) {
    return (
      <SafeAreaView style={styles.screen}>
        <Loading />
      </SafeAreaView>
    );
  }
  if (!effectiveRecord || !def || !effectiveRecord.videoUri || !unpacked || !overlay) {
    return (
      <SafeAreaView style={styles.screen}>
        <Empty
          title={tr('这条记录没有可回放的轨迹视频')}
          hint={tr('录像文件可能已被清理，或者这是旧版本/手填保存的记录。')}
        />
      </SafeAreaView>
    );
  }

  const title = `${def.name} · ${effectiveRecord.load} kg`;
  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <Stack.Screen options={{ title }} />
      <ScrollView contentContainerStyle={styles.content}>
        <VbtReplayPlayer
          uri={effectiveRecord.videoUri}
          def={def}
          loadKg={effectiveRecord.load}
          fileFps={unpacked.fps}
          date={toISODate(new Date(effectiveRecord.startedAt))}
          overlay={overlay}
          height={Math.min(520, Math.round(screenH * 0.62))}
        />
        <Text style={text.caption}>
          {tr('最快一次 {v} m/s · 杠铃片 {cm} cm · 含 2D 动作轨迹与实时速率，可存入相册或分享。', {
            v: decimal(effectiveRecord.v, 2),
            cm: Math.round(unpacked.plateCm),
          })}
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
});
