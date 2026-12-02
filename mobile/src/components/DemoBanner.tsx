import { useSQLiteContext } from 'expo-sqlite';
import { useState } from 'react';
import { Alert, Pressable, StyleSheet, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { enterDemoMode, exitDemoMode } from '@/state/demoMode';
import { colors } from '@/theme';
import { clearDemoLink } from '@/web/demoQuery';

/** Top safe-area edges for a tab screen. The demo banner already occupies that inset, so the screen does not add it again. */
export function useTabTopEdges(): 'top'[] {
  const { current } = useAthlete();
  return current?.is_demo === 1 ? [] : ['top'];
}

export function useDemoActions() {
  const db = useSQLiteContext();
  const { reload, select } = useAthlete();
  const [busy, setBusy] = useState(false);

  async function run(task: () => Promise<number | null>) {
    if (busy) return;
    setBusy(true);
    try {
      const id = await task();
      await reload();
      if (id != null) select(id);
    } catch (e) {
      Alert.alert(tr('没能打开示例数据'), String(e));
    } finally {
      setBusy(false);
    }
  }

  return {
    busy,
    enter: () => run(() => enterDemoMode(db)),
    exit: (clear = false) =>
      run(async () => {
        clearDemoLink();
        return exitDemoMode(db, undefined, { clear });
      }),
  };
}

/** Shown on every tab while the sample athlete is selected. */
export function DemoBanner() {
  const { exit, busy } = useDemoActions();
  return (
    <SafeAreaView edges={['top']} style={styles.banner}>
      <Text style={styles.label} numberOfLines={1}>
        {tr('示例数据，不会同步到云端')}
      </Text>
      <Pressable accessibilityRole="button" accessibilityLabel={tr('退出示例')} disabled={busy} onPress={() => exit(false)} hitSlop={8}>
        <Text style={styles.exit}>{tr('退出示例')}</Text>
      </Pressable>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  banner: { backgroundColor: colors.accentTile, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 8 },
  label: { flex: 1, color: colors.text, fontSize: 13, fontWeight: '600' },
  exit: { color: colors.accent, fontSize: 14, fontWeight: '700' },
});
