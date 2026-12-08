import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useDemoActions, useTabTopEdges } from '@/components/DemoBanner';
import { Icon } from '@/components/Icon';
import { PressScale } from '@/components/motion';
import { Button } from '@/components/ui';
import { exportAthlete, findSameAthlete, importAthlete } from '@/db/athleteData';
import { listBodyMass, recordBodyMass } from '@/db/bodyMass';
import { LATEST_VERSION } from '@/db/migrations';
import { clearSavedVideoUris, createAthlete, listVbtVideoUris, updateAthlete, type Athlete } from '@/db/repo';
import { athleteName } from '@/domain/athletes';
import { describeBackup, parseAthleteFile } from '@/domain/backup';
import { CLEARANCE_CM, dunkLine, RIM_CM } from '@/domain/dunk';
import { toISODate } from '@/domain/dates';
import { pushOff } from '@/domain/fvp';
import { parseGoalDate } from '@/domain/goal';
import { readProfile } from '@/domain/profile';
import { LANGS, tr } from '@/i18n';
import { deleteSavedVideos, savedVideos } from '@/media/videos';
import { pickBackupText, shareAthleteFile } from '@/sync/files';
import { useAthlete } from '@/state/athlete';
import { useLang, type LangChoice } from '@/state/lang';
import { useOptionalSync } from '@/state/sync';
import { colors, radius, text } from '@/theme';

export default function Me() {
  const { current, reload } = useAthlete();
  const topEdges = useTabTopEdges();
  // The profile as it was just saved; the form says so until it is edited or replaced (an import, another athlete).
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const shown = current ? JSON.stringify(current) : null;
  // Changes typed into the profile and not saved yet: switching athlete would throw them away, so it asks first.
  const edited = useRef(false);
  const leaveProfile = (go: () => void) => {
    if (!edited.current) return go();
    Alert.alert(tr('档案还没保存'), tr('换人后，刚才改的档案不会保存。'), [
      { text: tr('继续编辑'), style: 'cancel' },
      {
        text: tr('不保存，换人'),
        style: 'destructive',
        onPress: () => {
          edited.current = false;
          go();
        },
      },
    ]);
  };

  return (
    <SafeAreaView style={styles.screen} edges={topEdges}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={text.title}>{tr('我的')}</Text>

          <Athletes leaveProfile={leaveProfile} />

          {/* Keyed on the whole row so the form starts fresh when switching athlete or when an import replaces the profile. */}
          {current && (
            <ProfileForm
              key={shown}
              athlete={current}
              saved={savedAs != null && savedAs === shown}
              onEdit={() => (edited.current = true)}
              onSaved={async (athlete) => {
                edited.current = false;
                setSavedAs(JSON.stringify(athlete));
                await reload();
              }}
            />
          )}

          <LanguagePicker />

          <SyncRow />

          <PressScale scale={0.98} onPress={() => router.push('/gemini')} style={styles.athlete}>
            <Icon name="gallery" size={18} color={colors.textMuted} />
            <Text style={styles.athleteName}>{tr('AI 截图识读')}</Text>
            <Icon name="chevronRight" size={18} color={colors.textMuted} />
          </PressScale>

          {/* Copies of clips in the app's folder: only the native app ever made them. */}
          {Platform.OS !== 'web' && <OldVideos />}

          {Platform.OS === 'web' && (
            <Text style={styles.footnote}>{tr('网页版的数据保存在这个浏览器里，换浏览器或清除网站数据就看不到了，登录上面的云端同步就不怕丢。iPhone 上用 Safari 点「分享 → 添加到主屏幕」，之后从主屏幕图标打开，数据保存更稳。')}</Text>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** Isolates sync status reads so background sync toggles do not re-render the rest of the profile screen. */
function SyncRow() {
  const sync = useOptionalSync();
  return (
    <PressScale scale={0.98} onPress={() => router.push('/backup')} style={styles.athlete}>
      <Icon name="cloud" size={18} color={sync?.conflict ? colors.warn : sync?.email ? colors.good : colors.textMuted} />
      <Text style={styles.athleteName}>{tr('数据备份与同步')}</Text>
      {sync && (
        <Text style={[styles.syncState, sync.conflict ? styles.syncWarn : sync.email ? styles.syncOn : undefined]}>
          {sync.conflict ? tr('有冲突待处理') : sync.email ? tr('已开启') : tr('仅存本机')}
        </Text>
      )}
      <Icon name="chevronRight" size={18} color={colors.textMuted} />
    </PressScale>
  );
}

/** The app's language: the phone's, or one picked here. Picking redraws the whole app. */
function LanguagePicker() {
  const { choice, choose } = useLang();
  const options: { key: LangChoice; label: string }[] = [{ key: 'system', label: tr('跟随手机') }, ...LANGS.map((l) => ({ key: l.code, label: l.name }))];
  return (
    <View style={{ gap: 10 }}>
      <Text style={text.section}>{tr('语言')}</Text>
      <View style={styles.langRow}>
        {options.map((o) => {
          const selected = o.key === choice;
          return (
            <Pressable key={o.key} accessibilityRole="radio" accessibilityState={{ selected }} onPress={() => choose(o.key)} style={[styles.lang, selected && styles.athleteSelected]}>
              <Text style={[styles.langName, selected && { color: colors.accent }]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** Everyone who uses this phone: pick whose data the app shows, add people, and move one person's data in or out. */
function Athletes({ leaveProfile }: { leaveProfile: (go: () => void) => void }) {
  const db = useSQLiteContext();
  const { athletes, current, select, reload } = useAthlete();
  const demo = useDemoActions();
  const hasDemo = athletes.some((a) => a.is_demo === 1);

  function confirmClear() {
    Alert.alert(tr('清除示例运动员？'), tr('示例运动员和里面的测试、训练会从这台设备删掉。你自己的记录不动。'), [
      { text: tr('取消'), style: 'cancel' },
      { text: tr('清除'), style: 'destructive', onPress: () => void demo.exit(true) },
    ]);
  }
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'export' | 'import' | null>(null);

  // A double tap, or Return plus the button, fires twice before the name box clears; only the first adds someone.
  const adding = useRef(false);
  const transferBusy = useRef(false);

  async function add() {
    if (adding.current || !name.trim()) return;
    adding.current = true;
    try {
      const id = await createAthlete(db, name.trim());
      setName('');
      await reload();
      select(id);
    } catch (e) {
      console.error('Could not add athlete:', e);
      Alert.alert(tr('保存失败'), e instanceof Error ? e.message : String(e));
    } finally {
      adding.current = false;
    }
  }

  async function exportFile() {
    if (!current || transferBusy.current) return;
    transferBusy.current = true;
    setBusy('export');
    try {
      await shareAthleteFile(await exportAthlete(db, current.id));
    } catch (e) {
      console.error('Could not export athlete:', e);
      Alert.alert(tr('导出失败：{p}', { p: e instanceof Error ? e.message : String(e) }));
    } finally {
      transferBusy.current = false;
      setBusy(null);
    }
  }

  async function importFile() {
    if (transferBusy.current) return;
    let picked: string | null;
    try {
      picked = await pickBackupText();
    } catch (e) {
      console.error('Could not read athlete file:', e);
      Alert.alert(tr('没有导入'), e instanceof Error ? e.message : String(e));
      return;
    }
    if (picked == null) return;
    const parsed = parseAthleteFile(picked, LATEST_VERSION);
    if (!parsed.ok) {
      Alert.alert(tr('没有导入'), parsed.problem);
      return;
    }
    const file = parsed.file;
    const run = async (replace?: number) => {
      if (transferBusy.current) return;
      transferBusy.current = true;
      setBusy('import');
      try {
        const r = await importAthlete(db, file, { replace });
        if (!r.ok) {
          Alert.alert(tr('没有导入'), r.problem);
          return;
        }
        await reload();
        select(r.athleteId);
      } catch (e) {
        console.error('Could not import athlete:', e);
        Alert.alert(tr('没有导入'), e instanceof Error ? e.message : String(e));
      } finally {
        transferBusy.current = false;
        setBusy(null);
      }
    };
    let same: Awaited<ReturnType<typeof findSameAthlete>>;
    let here: string | null = null;
    try {
      same = await findSameAthlete(db, file);
      if (same) here = describeBackup(await exportAthlete(db, same.id));
    } catch (e) {
      console.error('Could not inspect athlete before import:', e);
      Alert.alert(tr('没有导入'), e instanceof Error ? e.message : String(e));
      return;
    }
    if (!same) {
      // Added next to everyone else, so nothing on the phone changes.
      await run();
      return;
    }
    Alert.alert(
      tr('更新{name}的数据？', { name: athleteName(same.name) }),
      tr('文件里：{file}\n手机上现在：{here}\n\n{name}在这台手机上的记录会换成文件里的，只在这台手机上记的会没有，不能撤销；需要的话先导出一份。其他人的数据不受影响。', { file: describeBackup(file), here: here!, name: athleteName(same.name) }),
      [
        { text: tr('取消'), style: 'cancel' },
        { text: tr('更新'), style: 'destructive', onPress: () => void run(same.id) },
      ],
    );
  }

  return (
    <View style={{ gap: 10 }}>
      <Text style={text.section}>{tr('测试对象')}</Text>
      {athletes.map((a) => {
        const selected = a.id === current?.id;
        return (
          <Pressable key={a.id} accessibilityRole="radio" accessibilityState={{ selected }} onPress={() => !selected && leaveProfile(() => select(a.id))} style={[styles.athlete, selected && styles.athleteSelected]}>
            <Icon name="user" size={18} color={selected ? colors.accent : colors.textMuted} />
            <Text style={[styles.athleteName, selected && { color: colors.accent }]}>{athleteName(a.name)}</Text>
            {a.is_demo === 1 && <Text style={styles.badge}>{tr('示例')}</Text>}
            {selected && <Icon name="check" size={18} color={colors.accent} />}
          </Pressable>
        );
      })}
      <View style={styles.addRow}>
        <TextInput
          accessibilityLabel={tr('新运动员的名字')}
          value={name}
          onChangeText={setName}
          onSubmitEditing={() => leaveProfile(add)}
          placeholder={tr('添加一个人：输入名字')}
          placeholderTextColor={colors.textFaint}
          returnKeyType="done"
          style={[styles.input, { flex: 1 }]}
        />
        <Button label={tr('添加')} variant="secondary" onPress={() => leaveProfile(add)} disabled={!name.trim()} style={{ paddingHorizontal: 18 }} />
      </View>
      {athletes.length > 1 && (
        <Pressable accessibilityRole="button" onPress={() => leaveProfile(() => router.push('/team'))} style={styles.athlete}>
          <Icon name="trend" size={18} color={colors.textMuted} />
          <Text style={styles.athleteName}>{tr('团队总览')}</Text>
          <Icon name="chevronRight" size={18} color={colors.textMuted} />
        </Pressable>
      )}
      <View style={styles.addRow}>
        {current && <Button label={tr('导出 {name} 的数据', { name: athleteName(current.name) })} variant="ghost" onPress={exportFile} busy={busy === 'export'} style={{ flex: 1 }} />}
        <Button label={tr('导入运动员')} variant="ghost" onPress={() => leaveProfile(importFile)} busy={busy === 'import'} style={{ flex: 1 }} />
      </View>
      {current?.is_demo !== 1 && <Button label={tr('体验示例数据')} accessibilityLabel={tr('体验示例数据')} onPress={demo.enter} busy={demo.busy} />}
      {hasDemo && <Button label={tr('清除示例数据')} accessibilityLabel={tr('清除示例数据')} variant="ghost" onPress={confirmClear} />}
      <Text style={styles.footnote}>{tr('一台手机可以记好几个人，测之前先点选是谁。导出的文件只含这个人的数据，可以发给本人导入到他自己的手机；云端同步备份的是这台手机上的所有人。')}</Text>
      <Text style={styles.footnote}>{tr('示例运动员只留在这台设备上，不会进备份，也不会同步到云端。')}</Text>
    </View>
  );
}

function ProfileForm({ athlete, saved, onEdit, onSaved }: { athlete: Athlete; saved: boolean; onEdit: () => void; onSaved: (saved: Athlete) => Promise<void> }) {
  const db = useSQLiteContext();
  const [name, setName] = useState(athleteName(athlete.name));
  const [mass, setMass] = useState(athlete.body_mass_kg?.toString() ?? '');
  const [reach, setReach] = useState(athlete.standing_reach_cm?.toString() ?? '');
  const [leg, setLeg] = useState(athlete.leg_length_cm?.toString() ?? '');
  const [squat, setSquat] = useState(athlete.squat_height_cm?.toString() ?? '');
  const [rim, setRim] = useState(athlete.rim_height_cm?.toString() ?? '');
  const [clearance, setClearance] = useState(athlete.dunk_clearance_cm?.toString() ?? '');
  const [goal, setGoal] = useState(athlete.goal_date ?? '');
  const [saving, setSaving] = useState(false);
  const [edited, setEdited] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const edit = (set: (v: string) => void) => (v: string) => {
    set(v);
    setEdited(true);
    onEdit();
  };
  const goalDate = parseGoalDate(goal);
  const profile = readProfile({ mass, reach, leg, squat, rim, clearance });
  const numbers = profile.ok ? profile.values : null;
  const legCm = numbers?.leg_length_cm ?? null;
  const squatCm = numbers?.squat_height_cm ?? null;
  const hpo = legCm != null && squatCm != null ? pushOff(legCm, squatCm) : null;

  async function save() {
    if (!name.trim() || !goalDate.ok || !numbers) return;
    setSaving(true);
    setSaveError(null);
    try {
      // A new weight goes into the history too, so tests are read against the mass of their own week.
      const kg = numbers.body_mass_kg;
      if (kg != null && (kg !== athlete.body_mass_kg || (await listBodyMass(db, athlete.id)).length === 0)) {
        await recordBodyMass(db, athlete.id, kg, toISODate(new Date()));
      }
      const next = {
        ...athlete,
        // The default athlete keeps its stored name unless it was renamed, so it still reads right after a language switch.
        name: name.trim() === athleteName(athlete.name) ? athlete.name : name.trim(),
        ...numbers,
        goal_date: goalDate.date,
      };
      await updateAthlete(db, next);
      await onSaved(next);
      setEdited(false);
    } catch (e) {
      setSaveError(tr('没保存上：{e}', { e: String(e) }));
    } finally {
      setSaving(false);
    }
  }
  const justSaved = saved && !edited;

  return (
    <View style={{ gap: 10 }}>
      <Text style={text.section}>{tr('档案')}</Text>
      <Field label={tr('名字')} value={name} onChangeText={edit(setName)} />
      <Field label={tr('体重（kg）')} value={mass} onChangeText={edit(setMass)} keyboardType="decimal-pad" />
      <Field label={tr('站立摸高（cm）')} value={reach} onChangeText={edit(setReach)} keyboardType="decimal-pad" />
      <Field label={tr('腿长（cm）· 踮脚站立，大转子到脚尖')} value={leg} onChangeText={edit(setLeg)} keyboardType="decimal-pad" />
      <Field label={tr('90° 下蹲时大转子离地（cm）')} value={squat} onChangeText={edit(setSquat)} keyboardType="decimal-pad" />
      <Text style={styles.footnote}>
        {hpo != null
          ? tr('蹬伸距离 {hpo} cm，用于力-速度曲线。', { hpo: Math.round(hpo * 100) })
          : legCm != null && squatCm != null
            ? tr('腿长减下蹲高度应在 15–70 cm 之间，检查一下两个数。')
            : tr('后两项用于力-速度曲线：大转子是大腿外侧最突出的骨点，下蹲到膝关节 90°、脚跟着地时量。')}
      </Text>
      <Text style={[text.section, { paddingTop: 8 }]}>{tr('扣篮目标')}</Text>
      <Field label={tr('篮筐高度（cm）')} value={rim} onChangeText={edit(setRim)} keyboardType="decimal-pad" placeholder={String(RIM_CM)} />
      <Field label={tr('过筐余量（cm）· 手要高出篮筐多少才扣得进')} value={clearance} onChangeText={edit(setClearance)} keyboardType="decimal-pad" placeholder={String(CLEARANCE_CM)} />
      <Text style={styles.footnote}>{tr('扣篮线 {rim} cm。单手能抓住球约需高出篮筐 15 cm；手小要托球或想双手扣，余量再加大。', { rim: dunkLine(numbers?.rim_height_cm, numbers?.dunk_clearance_cm) })}</Text>
      <Field label={tr('目标日 · 哪天前要扣进')} value={goal} onChangeText={edit(setGoal)} placeholder="2026-12-01" autoCapitalize="none" autoCorrect={false} />
      <Text style={[styles.footnote, !goalDate.ok && { color: colors.warn }]}>
        {goalDate.ok ? tr('计划按它倒推：不到 6 周不再开力量块，最后 10 天量减半，当天测摸高、试扣。') : goalDate.problem}
      </Text>
      {!profile.ok && <Text style={[styles.footnote, { color: colors.warn }]}>{profile.problem}</Text>}
      {saveError && <Text style={[styles.footnote, { color: colors.warn }]}>{saveError}</Text>}
      <Button label={justSaved ? tr('已保存') : tr('保存')} onPress={save} busy={saving} disabled={!edited || !name.trim() || !goalDate.ok || !profile.ok} />
    </View>
  );
}

/** Copies of marked clips that earlier versions kept; the originals are still in the photo library. */
function OldVideos() {
  const db = useSQLiteContext();
  const [stored, setStored] = useState<{ count: number; bytes: number } | null>(null);
  const [clearing, setClearing] = useState(false);
  const clearingRef = useRef(false);

  useEffect(() => {
    let alive = true;
    listVbtVideoUris(db)
      .then((uris) => savedVideos(new Set(uris)))
      .then(
        (info) => {
          if (alive) setStored(info);
        },
        (e) => {
          console.warn('Could not read saved videos:', e);
          if (alive) setStored(null);
        },
      );
    return () => {
      alive = false;
    };
  }, [db]);

  if (!stored?.count) return null;
  const mb = Math.round(stored.bytes / 1e6);

  function confirmClear() {
    if (clearingRef.current) return;
    Alert.alert(tr('清理旧录像？'), tr('删除 App 里保存的 {count} 段录像副本，释放约 {mb} MB。原视频还在相册里，测试成绩不受影响。', { count: stored!.count, mb }), [
      { text: tr('取消'), style: 'cancel' },
      {
        text: tr('清理'),
        style: 'destructive',
        onPress: async () => {
          if (clearingRef.current) return;
          clearingRef.current = true;
          setClearing(true);
          try {
            const keepUris = new Set(await listVbtVideoUris(db));
            await deleteSavedVideos(keepUris);
            await clearSavedVideoUris(db);
            setStored({ count: 0, bytes: 0 });
          } catch (e) {
            console.error('Could not clear saved videos:', e);
            Alert.alert(tr('出错了'), e instanceof Error ? e.message : String(e));
          } finally {
            clearingRef.current = false;
            setClearing(false);
          }
        },
      },
    ]);
  }

  return (
    <View style={{ gap: 10 }}>
      <Text style={text.section}>{tr('存储')}</Text>
      <Text style={text.muted}>{tr('{count} 段旧录像，共 {mb} MB', { count: stored.count, mb })}</Text>
      <Button label={tr('清理旧录像')} variant="secondary" onPress={confirmClear} busy={clearing} />
    </View>
  );
}

function Field({ label, ...input }: { label: string } & React.ComponentProps<typeof TextInput>) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput accessibilityLabel={label} placeholderTextColor={colors.textFaint} style={styles.input} {...input} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 20, paddingTop: 28, gap: 24 },
  athlete: { minHeight: 56, borderRadius: radius.row, backgroundColor: colors.surface, paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1, borderColor: 'transparent' },
  athleteSelected: { borderColor: colors.accent },
  athleteName: { flex: 1, color: colors.text, fontSize: 15 },
  syncState: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
  syncOn: { color: colors.good },
  syncWarn: { color: colors.warn },
  badge: { color: colors.accent, fontSize: 12, fontWeight: '700', backgroundColor: colors.accentTile, paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, overflow: 'hidden' },
  addRow: { flexDirection: 'row', gap: 10, alignItems: 'stretch' },
  langRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  lang: { minHeight: 40, borderRadius: 12, backgroundColor: colors.surface, paddingHorizontal: 14, paddingVertical: 8, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'transparent' },
  langName: { color: colors.text, fontSize: 14, textAlign: 'center' },
  field: { gap: 6 },
  fieldLabel: { color: colors.textMuted, fontSize: 12 },
  input: { height: 48, borderRadius: 12, backgroundColor: colors.surface, color: colors.text, paddingHorizontal: 14, fontSize: 16 },
  footnote: { color: colors.textMuted, fontSize: 12, lineHeight: 18 },
});
