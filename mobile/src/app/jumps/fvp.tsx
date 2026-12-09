import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { FvChart } from '@/components/FvChart';
import { Icon } from '@/components/Icon';
import { TrendChart } from '@/components/TrendChart';
import { Button, Card, Chip } from '@/components/ui';
import { addLoadedJump, listLoadedJumps, profileSessions, type LoadedJump } from '@/db/jumps';
import { deleteTrial } from '@/db/repo';
import { parseNumber } from '@/domain/entry';
import { bandOf, EXERCISE_KINDS, fvProfile, heightPerLoad, MIN_R2, pushOff, suggestedLoads, suggestion, type FvProfile } from '@/domain/fvp';
import { LOADED_SJ } from '@/domain/metrics';
import { decimal, localized, tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { bumpDbVersion } from '@/state/dbCache';
import { useSyncEpoch } from '@/state/sync';
import { useAsyncLoad } from '@/state/useAsyncLoad';
import { colors, fonts, text } from '@/theme';

const COLOR = LOADED_SJ.color;
const SIDE_TEXT = localized({
  force: '力量端偏弱：重负荷下推不动，轻负荷下的速度相对够用',
  balanced: '力量端和速度端比较均衡',
  velocity: '速度端偏弱：力量够，但轻负荷下动作不够快',
});
const EMPTY_JUMPS: LoadedJump[] = [];

function shortDate(iso: string) {
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Loaded squat jumps at several loads → force-velocity profile, how far it is from optimal, and what to train. */
export default function ForceVelocity() {
  const { session } = useLocalSearchParams<{ session: string }>();
  const db = useSQLiteContext();
  const { current } = useAthlete();
  const syncEpoch = useSyncEpoch();
  const [kg, setKg] = useState('0');
  const [cm, setCm] = useState('');
  const [saving, setSaving] = useState(false);

  const loadJumps = useCallback(async () => listLoadedJumps(db, current!.id), [db, current]);
  const { data: loadedJumps, reload } = useAsyncLoad<LoadedJump[]>({
    enabled: current != null,
    scopeKey: current?.id ?? null,
    cacheKey: current ? `fvp:${current.id}` : null,
    db,
    syncEpoch,
    load: loadJumps,
  });
  const all = loadedJumps ?? EMPTY_JUMPS;

  const mass = current?.body_mass_kg ?? null;
  const hpo = current?.leg_length_cm != null && current.squat_height_cm != null ? pushOff(current.leg_length_cm, current.squat_height_cm) : null;

  const today = useMemo(() => all.filter((j) => j.session_id === session), [all, session]);
  const perLoad = useMemo(() => heightPerLoad(today), [today]);
  const loads = useMemo(() => (mass != null && mass > 0 ? suggestedLoads(mass) : []), [mass]);
  const { history, shown, advice, fvPoints, pmaxPoints } = useMemo(() => {
    if (mass == null || mass <= 0 || hpo == null) {
      return { history: [], shown: undefined, advice: null, fvPoints: [], pmaxPoints: [] };
    }
    const sessions = profileSessions(all);
    const hist = sessions
      .map((s) => ({ ...s, profile: fvProfile(mass, hpo, s.jumps) }))
      .filter((s): s is typeof s & { profile: FvProfile } => s.profile != null);
    const active = hist.find((s) => s.sessionId === session) ?? hist.at(-1);
    const adv = suggestion(hist.filter((s) => s.startedAt <= (active?.startedAt ?? '')).map((s) => s.profile.fvPct));
    const recent = hist.slice(-12);
    return {
      history: hist,
      shown: active,
      advice: adv,
      fvPoints: recent.map((s) => ({ label: shortDate(s.startedAt), value: s.profile.fvPct, display: String(Math.round(s.profile.fvPct)) })),
      pmaxPoints: recent.map((s) => ({ label: shortDate(s.startedAt), value: s.profile.pmax, display: decimal(s.profile.pmax, 1) })),
    };
  }, [all, mass, hpo, session]);

  if (mass == null || mass <= 0 || hpo == null) {
    return (
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
        <Card style={{ gap: 10 }}>
          <Text style={text.section}>{tr('先在「我的」填三个数')}</Text>
          <Text style={text.muted}>{tr('体重、腿长（踮脚站立，大转子到脚尖）、膝关节 90° 下蹲时大转子离地的高度。后两个只量一次，用来算蹬伸距离。')}</Text>
          <Button label={tr('去填写')} onPress={() => router.navigate('/me')} />
        </Card>
      </ScrollView>
    );
  }

  const load = parseNumber(kg);
  const height = parseNumber(cm);
  const loadOk = load != null && load >= 0 && load <= 300;
  const heightOk = height != null && height >= LOADED_SJ.range![0] && height <= LOADED_SJ.range![1];

  async function logManual() {
    if (!current || !loadOk || !heightOk) return;
    setSaving(true);
    try {
      await addLoadedJump(db, current.id, session, load!, height!);
      bumpDbVersion(db);
      Haptics.selectionAsync();
      setCm('');
      reload();
    } catch (e) {
      Alert.alert(tr('保存失败'), String(e));
    } finally {
      setSaving(false);
    }
  }

  function measureVideo() {
    if (!loadOk) return Alert.alert(tr('先填负重'), tr('负重包括杠铃杆（史密斯机按机器标注的杆重算），徒手跳填 0。'));
    router.push({ pathname: '/measure/capture', params: { metric: LOADED_SJ.code, session, from: 'fvp', load: String(load) } });
  }

  function remove(j: LoadedJump) {
    Alert.alert(tr('删除这一跳？'), '', [
      { text: tr('取消'), style: 'cancel' },
      {
        text: tr('删除'),
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteTrial(db, j.id);
            bumpDbVersion(db);
            reload();
          } catch (e) {
            console.error('Could not delete loaded jump:', e);
            Alert.alert(tr('保存失败'), String(e));
          }
        },
      },
    ]);
  }

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
        <Text style={text.muted}>{tr('史密斯机负重蹲跳：蹲到膝关节 90°（可以轻碰跳箱）停 2 秒，不往下顿，直接全力跳，落地时腿伸直。每级负重跳 2–3 次，次间休 2 分钟。')}</Text>

        {today.length > 0 && (
          <Card style={{ gap: 4 }}>
            {perLoad.map((p) => (
              <View key={p.loadKg} style={styles.loadRow}>
                <Text style={styles.load}>{p.loadKg} kg</Text>
                <View style={styles.jumps}>
                  {today
                    .filter((j) => j.loadKg === p.loadKg)
                    .map((j) => (
                      <Pressable key={j.id} accessibilityRole="button" accessibilityLabel={tr('删除 {loadKg} kg 的 {heightCm} cm', { loadKg: p.loadKg, heightCm: decimal(j.heightCm, 1) })} onPress={() => remove(j)} style={styles.jump}>
                        <Text style={styles.jumpText}>{decimal(j.heightCm, 1)}</Text>
                        <Icon name="trash" size={12} color={colors.textMuted} />
                      </Pressable>
                    ))}
                </View>
                <Text style={styles.mean}>{decimal(p.heightCm, 1)} cm</Text>
              </View>
            ))}
            <Text style={text.caption}>{tr('右边是每级最好两跳的平均，用来算曲线。')}</Text>
          </Card>
        )}

        <Card style={{ gap: 12 }}>
          <Text style={text.section}>{tr('下一跳')}</Text>
          <View style={styles.chips}>
            {loads.map((l) => (
              <Chip key={l} label={`${l}`} selected={load === l} onPress={() => setKg(String(l))} color={COLOR} />
            ))}
          </View>
          <View style={styles.fields}>
            <Field label={tr('负重（含杆）')} unit="kg" value={kg} onChange={setKg} />
            <Field label={tr('跳高（手填）')} unit="cm" value={cm} onChange={setCm} />
          </View>
          <Button label={tr('录像测这一跳')} onPress={measureVideo} disabled={!loadOk} />
          <Button label={tr('记手填的跳高')} variant="secondary" onPress={logManual} disabled={!loadOk || !heightOk} busy={saving} />
          <Text style={text.caption}>{tr('建议负重约为体重的 0、25%、50%、75%，最重一级能跳 10 cm 左右最好。用 My Jump 等 App 测过的跳高也可以直接手填。')}</Text>
        </Card>

        {shown ? (
          <ProfileCard profile={shown.profile} isToday={shown.sessionId === session} date={shortDate(shown.startedAt)} hpo={hpo} />
        ) : (
          <Text style={text.muted}>{tr('至少两级不同负重后，这里会画出你的力-速度曲线。')}</Text>
        )}

        {advice && (
          <Card style={{ gap: 8 }}>
            <Text style={text.section}>{tr('训练建议 · {name}', { name: advice.band.name })}</Text>
            {!advice.confirmed && (
              <Text style={[text.muted, { color: colors.warn }]}>{tr('单次测试的斜率误差较大。下次复测仍在这一侧，再按这个配比调整训练。')}</Text>
            )}
            <Text style={text.body}>{tr('每周 6 个下肢练习：{p}', { p: advice.band.mix.map((m) => `${m.kind} ${m.n}`).join(' · ') })}</Text>
            <Text style={text.muted}>{tr('VBT 速度损失到 {velocityLoss}% 就停组。', { velocityLoss: Math.round(advice.band.velocityLoss * 100) })}</Text>
            {EXERCISE_KINDS.filter((k) => advice.band.mix.some((m) => m.kind === k.kind)).map((k) => (
              <View key={k.kind} style={styles.kind}>
                <Text style={styles.kindName}>{k.kind}</Text>
                <View style={{ flex: 1 }}>
                  <Text style={text.body}>{k.what}</Text>
                  <Text style={text.caption}>{k.zone}</Text>
                </View>
              </View>
            ))}
            <Text style={text.caption}>{tr('只是建议，不会改你的训练计划。每 4 周复测一次；约 8 周后 CMJ 和 Pmax 没涨，就换回均衡配比。')}</Text>
          </Card>
        )}

        {history.length > 1 && (
          <Card style={{ gap: 10 }}>
            <Text style={text.section}>{tr('历次测试 · FV%（100 = 均衡）')}</Text>
            <TrendChart color={COLOR} points={fvPoints} />
            <Text style={text.section}>{tr('Pmax（W/kg）')}</Text>
            <TrendChart color={colors.accent} points={pmaxPoints} />
            <Text style={text.caption}>{tr('按现在的体重和蹬伸距离重算。')}</Text>
          </Card>
        )}
      </ScrollView>
      <View style={styles.footer}>
        <Button label={tr('完成')} variant={today.length ? 'primary' : 'secondary'} onPress={() => router.back()} />
      </View>
    </SafeAreaView>
  );
}

function ProfileCard({ profile, isToday, date, hpo }: { profile: FvProfile; isToday: boolean; date: string; hpo: number }) {
  const band = bandOf(profile.fvPct);
  const unloaded = profile.points.find((p) => p.loadKg === 0);
  return (
    <Card style={{ gap: 10 }}>
      <Text style={text.section}>{isToday ? tr('今天的力-速度曲线') : tr('最近一次的力-速度曲线 · {date}', { date })}</Text>
      <FvChart profile={profile} color={COLOR} />
      <View style={styles.legend}>
        <View style={[styles.swatch, { backgroundColor: COLOR }]} />
        <Text style={text.caption}>{tr('你的曲线')}</Text>
        <View style={[styles.swatch, { backgroundColor: colors.textSoft, height: 1 }]} />
        <Text style={text.caption}>{tr('同样功率下跳得最高的曲线')}</Text>
      </View>
      <View style={styles.stats}>
        <Stat label="F0" value={decimal(profile.f0, 1)} unit="N/kg" />
        <Stat label="v0" value={decimal(profile.v0, 2)} unit="m/s" />
        <Stat label="Pmax" value={decimal(profile.pmax, 1)} unit="W/kg" />
        <Stat label="FV%" value={String(Math.round(profile.fvPct))} unit="" main />
      </View>
      <Text style={text.body}>{tr('{SIDE_TEXT}（{name}）。', { SIDE_TEXT: SIDE_TEXT[band.side], name: band.name })}</Text>
      {unloaded && profile.optimalHeightCm > unloaded.heightCm + 0.5 && (
        <Text style={text.muted}>{tr('功率不变、只把曲线调到最优，徒手蹲跳约从 {heightCm} 到 {optimalHeightCm} cm；更大的进步要靠 Pmax 本身提高。', { heightCm: decimal(unloaded.heightCm, 1), optimalHeightCm: decimal(profile.optimalHeightCm, 1) })}</Text>
      )}
      {profile.r2 < MIN_R2 && <Text style={[text.muted, { color: colors.warn }]}>{tr('几个点不太在一条直线上（R² {r2}），检查有没有标错帧或跳之前往下顿了，可以把偏离的那级重跳。', { r2: decimal(profile.r2, 2) })}</Text>}
      <Text style={text.caption}>{tr('按 {length} 级负重、蹬伸距离 {hpo} cm 计算（Samozino 简易法）。', { length: profile.points.length, hpo: Math.round(hpo * 100) })}</Text>
    </Card>
  );
}

function Stat({ label, value, unit, main }: { label: string; value: string; unit: string; main?: boolean }) {
  return (
    <View style={styles.stat}>
      <Text style={text.caption}>{label}</Text>
      <Text style={[styles.statValue, main && { color: COLOR }]}>{value}</Text>
      <Text style={text.caption}>{unit}</Text>
    </View>
  );
}

function Field({ label, unit, value, onChange }: { label: string; unit: string; value: string; onChange: (s: string) => void }) {
  return (
    <View style={styles.field}>
      <Text style={text.caption}>{label}</Text>
      <View style={styles.fieldRow}>
        <TextInput
          value={value}
          onChangeText={onChange}
          keyboardType="decimal-pad"
          placeholder="—"
          placeholderTextColor={colors.textFaint}
          style={styles.input}
          accessibilityLabel={tr('{label}（{unit}）', { label, unit })}
        />
        <Text style={styles.unit}>{unit}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
  loadRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.divider },
  load: { width: 64, color: colors.text, fontFamily: fonts.numeric, fontSize: 18 },
  jumps: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  jump: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 4, minHeight: 28, borderRadius: 14, backgroundColor: colors.surfaceRaised },
  jumpText: { color: colors.textSoft, fontFamily: fonts.numeric, fontSize: 15 },
  mean: { color: COLOR, fontFamily: fonts.numericBold, fontSize: 20 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  fields: { flexDirection: 'row', gap: 10 },
  field: { flex: 1, gap: 4 },
  fieldRow: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  input: { flex: 1, height: 44, borderRadius: 12, backgroundColor: colors.surfaceRaised, color: colors.text, fontFamily: fonts.numeric, fontSize: 20, textAlign: 'center' },
  unit: { color: colors.textMuted, fontSize: 11 },
  legend: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  swatch: { width: 16, height: 3, borderRadius: 2 },
  stats: { flexDirection: 'row', justifyContent: 'space-between' },
  stat: { alignItems: 'center', gap: 2, flex: 1 },
  statValue: { color: colors.text, fontFamily: fonts.numericBold, fontSize: 26 },
  kind: { flexDirection: 'row', gap: 10, paddingTop: 6 },
  kindName: { width: 72, color: COLOR, fontSize: 13, fontWeight: '700' },
  footer: { paddingHorizontal: 16, paddingTop: 8 },
});
