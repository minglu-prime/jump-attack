import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Button, Digits } from '@/components/ui';
import { angleBetween } from '@/domain/mobility';
import { tr } from '@/i18n';
import { needsMotionPermission, requestMotionPermission, startGravity, type Vec } from '@/media/gravity';
import { colors, fonts, radius } from '@/theme';

/** Live angle from the accelerometer: zero it in the start position, move the limb, then take the reading. */
export function Inclinometer({ onUse }: { onUse: (degrees: number) => void }) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [hasReading, setHasReading] = useState(false);
  const [zeroed, setZeroed] = useState(false);
  const [shownAngle, setShownAngle] = useState<number | null>(null);
  // Keep raw 60 Hz gravity samples in refs and only trigger a React render when the displayed integer degree changes.
  const gravityRef = useRef<Vec | null>(null);
  const zeroRef = useRef<Vec | null>(null);
  const lastAngleRef = useRef<number | null>(null);
  // In a browser on iOS the motion sensor stays silent until the user allows it with a tap.
  const [permitted, setPermitted] = useState(() => !needsMotionPermission());

  useEffect(() => {
    if (!permitted) return;
    let sub: { remove: () => void } | null = null;
    let alive = true;
    // Light smoothing so a steady hand reads a steady number.
    startGravity((m) => {
      const prev = gravityRef.current;
      const next = prev ? { x: prev.x * 0.7 + m.x * 0.3, y: prev.y * 0.7 + m.y * 0.3, z: prev.z * 0.7 + m.z * 0.3 } : m;
      gravityRef.current = next;
      if (!prev) setHasReading(true);
      const z = zeroRef.current;
      if (z) {
        const rounded = Math.round(angleBetween(z, next));
        if (rounded !== lastAngleRef.current) {
          lastAngleRef.current = rounded;
          setShownAngle(rounded);
        }
      }
    })
      .then((s) => {
        if (!alive) return s?.remove();
        sub = s;
        setAvailable(s != null);
      })
      .catch((e) => {
        console.warn('Could not start accelerometer:', e);
        if (alive) setAvailable(false);
      });
    return () => {
      alive = false;
      sub?.remove();
    };
  }, [permitted]);

  if (!permitted) {
    return (
      <View style={styles.box}>
        <Text style={styles.hint}>{tr('浏览器要先允许读取手机的运动传感器，才能用手机量角度。')}</Text>
        <Button
          label={tr('允许使用运动传感器')}
          variant="secondary"
          onPress={() =>
            requestMotionPermission()
              .then(setPermitted)
              .catch((e) => console.warn('Could not request motion permission:', e))
          }
          style={{ alignSelf: 'stretch' }}
        />
      </View>
    );
  }

  if (available === false) return <Text style={styles.hint}>{tr('这台设备没有可用的加速度计，请手动输入角度。')}</Text>;

  function setZeroPoint() {
    const g = gravityRef.current;
    if (!g) return;
    zeroRef.current = g;
    lastAngleRef.current = 0;
    setZeroed(true);
    setShownAngle(0);
  }

  return (
    <View style={styles.box}>
      <View style={styles.angleRow}>
        <Digits style={styles.angle}>{shownAngle != null ? String(shownAngle) : '—'}</Digits>
        <Text style={[styles.angle, styles.deg]}>°</Text>
      </View>
      <Text style={styles.hint}>{zeroed ? tr('移动到最大位置，手机停稳后点「用这个角度」') : tr('在起始位置把手机贴稳，点「归零」')}</Text>
      <View style={styles.buttons}>
        <Button label={tr('归零')} variant="secondary" onPress={setZeroPoint} disabled={!hasReading} style={{ flex: 1 }} />
        <Button label={tr('用这个角度')} onPress={() => shownAngle != null && onUse(shownAngle)} disabled={shownAngle == null} style={{ flex: 1 }} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 8, padding: 14, borderRadius: radius.chip, backgroundColor: colors.bg, alignItems: 'center' },
  angleRow: { flexDirection: 'row', alignItems: 'baseline' },
  angle: { color: colors.purple, fontFamily: fonts.numericBold, fontSize: 56, lineHeight: 60 },
  deg: { color: colors.textMuted, fontSize: 24 },
  hint: { color: colors.textMuted, fontSize: 12, textAlign: 'center' },
  buttons: { flexDirection: 'row', gap: 10, alignSelf: 'stretch' },
});
