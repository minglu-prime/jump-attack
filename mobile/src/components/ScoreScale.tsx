import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';

import { tick, usePressScale } from '@/components/motion';
import { tr } from '@/i18n';
import { colors, fonts } from '@/theme';

const SCORES = Array.from({ length: 11 }, (_, i) => i);

/** A 0–10 score in one tap: knee pain, or how hard a session was. Scores above `warnAbove` show in the warning colour. */
export function ScoreScale({
  label,
  value,
  onPick,
  hint,
  warnAbove = 10,
}: {
  label: string;
  value: number | null;
  onPick: (score: number) => void;
  /** What 0 and 10 mean. */
  hint: string;
  warnAbove?: number;
}) {
  return (
    <View style={{ gap: 8 }}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.row}>
        {SCORES.map((n) => (
          <ScoreCell key={n} n={n} label={label} selected={n === value} warn={n > warnAbove} onPick={onPick} />
        ))}
      </View>
      <Text style={styles.hint}>{hint}</Text>
    </View>
  );
}

function ScoreCell({ n, label, selected, warn, onPick }: { n: number; label: string; selected: boolean; warn: boolean; onPick: (score: number) => void }) {
  const press = usePressScale(0.95);
  const tone = warn ? colors.warn : colors.accent;
  return (
    <Animated.View style={[styles.cell, press.style]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={tr('{label} {n} 分', { label, n })}
        accessibilityState={{ selected }}
        hitSlop={4}
        pressRetentionOffset={12}
        onPressIn={press.onPressIn}
        onPressOut={press.onPressOut}
        onPress={() => {
          tick();
          onPick(n);
        }}
        style={[styles.dot, selected && { backgroundColor: tone, borderColor: tone }]}
      >
        <Text style={[styles.num, selected && { color: colors.onAccent }]}>{n}</Text>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  label: { color: colors.text, fontSize: 14, fontWeight: '600' },
  // The eleven boxes share the row: fixed 28 px boxes ran past the card on a 375 pt phone.
  row: { flexDirection: 'row', gap: 4 },
  cell: { flex: 1, maxWidth: 40 },
  dot: { flex: 1, minHeight: 32, paddingVertical: 4, borderRadius: 8, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  num: { color: colors.textMuted, fontFamily: fonts.numeric, fontSize: 15, fontVariant: ['tabular-nums'] },
  hint: { color: colors.textMuted, fontSize: 11 },
});
