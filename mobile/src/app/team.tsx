import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useCallback, useMemo } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { Icon } from '@/components/Icon';
import { Button, LoadFailed, Loading } from '@/components/ui';
import { athleteName } from '@/domain/athletes';
import type { TeamRow } from '@/domain/team';
import { decimal, tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { athleteProfileKey } from '@/state/dbCache';
import { useSyncEpoch } from '@/state/sync';
import { loadTeam } from '@/state/team';
import { useAsyncLoad } from '@/state/useAsyncLoad';
import { colors, fonts, radius, text } from '@/theme';

/** The coach's view: everyone on this phone, how far each is from their dunk line, what holds them back, recent touches. */
export default function Team() {
  const db = useSQLiteContext();
  const { athletes, select } = useAthlete();
  const syncEpoch = useSyncEpoch();
  const athletesKey = useMemo(() => athletes.map(athleteProfileKey).join(';'), [athletes]);

  const load = useCallback(() => loadTeam(db, athletes, syncEpoch), [db, athletes, syncEpoch]);
  const { data: rows, error, reload } = useAsyncLoad<TeamRow[]>({
    scopeKey: athletesKey,
    cacheKey: `team:${athletesKey}`,
    db,
    syncEpoch,
    load,
  });

  const open = useCallback(
    (id: number) => {
      select(id);
      router.push('/dunk');
    },
    [select],
  );

  const renderItem = useCallback(({ item }: { item: TeamRow }) => <Member row={item} onPress={() => open(item.id)} />, [open]);

  if (error) return <LoadFailed title={tr('团队没加载出来')} error={error} onRetry={reload} />;
  if (!rows) return <Loading />;
  return (
    <FlatList
      data={rows}
      keyExtractor={(row) => String(row.id)}
      renderItem={renderItem}
      ListHeaderComponent={<Text style={text.muted}>{tr('按离各自扣篮线的差距排，扣篮线按每个人自己的篮筐高度和过筐余量算。点一个人看他的扣篮诊断。')}</Text>}
      ListFooterComponent={<Button label={tr('测试日 · 全队轮流测')} variant="secondary" onPress={() => router.push({ pathname: '/test-day', params: { crew: 'all' } })} />}
      contentContainerStyle={styles.content}
      initialNumToRender={15}
      windowSize={7}
    />
  );
}

function Member({ row, onPress }: { row: TeamRow; onPress: () => void }) {
  const change = row.change == null ? null : `${row.change > 0 ? '+' : ''}${decimal(row.change, 1)}`;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={tr('看 {name} 的扣篮诊断', { name: athleteName(row.name) })} onPress={onPress} style={({ pressed }) => [styles.row, pressed && { opacity: 0.75 }]}>
      <Text style={styles.rank}>{row.rank ?? '–'}</Text>
      <View style={{ flex: 1, gap: 3 }}>
        <View style={styles.line}>
          <Text style={styles.name}>{athleteName(row.name)}</Text>
          <Text style={[styles.gap, row.gap.startsWith(tr('过线')) && { color: colors.good }]}>{row.gap}</Text>
        </View>
        <Text style={styles.detail}>{row.weakness.startsWith(tr('先测')) ? row.weakness : tr('短板：{weakness}', { weakness: row.weakness })}</Text>
        {row.recent.length > 0 && (
          <View style={styles.line}>
            <Text style={styles.detail}>{row.recent.map((t) => decimal(t.value, 1)).join(' · ')}</Text>
            {change && <Text style={[styles.detail, { color: row.change! > 0 ? colors.good : row.change! < 0 ? colors.warn : colors.textMuted }]}>{change}</Text>}
            <Text style={[styles.detail, { marginLeft: 'auto' }]}>{shortDate(row.lastAt!)}</Text>
          </View>
        )}
      </View>
      <Icon name="chevronRight" size={18} color={colors.textMuted} />
    </Pressable>
  );
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

const styles = StyleSheet.create({
  content: { padding: 20, paddingTop: 12, gap: 12 },
  row: { backgroundColor: colors.surface, borderRadius: radius.row, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 14 },
  rank: { width: 28, textAlign: 'center', color: colors.accent, fontFamily: fonts.numericBold, fontSize: 24 },
  line: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  name: { flexShrink: 1, color: colors.text, fontSize: 15, fontWeight: '600' },
  gap: { marginLeft: 'auto', color: colors.text, fontFamily: fonts.numeric, fontSize: 18 },
  detail: { color: colors.textMuted, fontSize: 12 },
});
