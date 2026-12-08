import { Tabs } from 'expo-router/tabs';
import { Fragment, useCallback, useMemo, type ReactElement } from 'react';
import type { ColorValue } from 'react-native';

import { DemoBanner } from '@/components/DemoBanner';
import { Icon } from '@/components/Icon';
import { tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { useLang } from '@/state/lang';
import { useSyncEpoch } from '@/state/sync';
import { colors } from '@/theme';

const iconColor = (color: ColorValue) => (typeof color === 'string' ? color : colors.textMuted);
const renderDemoHeader = () => <DemoBanner />;
const renderHomeIcon = ({ color }: { color: ColorValue }) => <Icon name="home" color={iconColor(color)} />;
const renderTrainIcon = ({ color }: { color: ColorValue }) => <Icon name="plan" color={iconColor(color)} />;
const renderHistoryIcon = ({ color }: { color: ColorValue }) => <Icon name="trend" color={iconColor(color)} />;
const renderMeIcon = ({ color }: { color: ColorValue }) => <Icon name="user" color={iconColor(color)} />;

const TAB_BAR_STYLE = { backgroundColor: colors.tabBar, borderTopColor: colors.divider };
const TAB_BAR_LABEL_STYLE = { fontSize: 11 };
const SCENE_STYLE = { backgroundColor: colors.bg };

// Explicitly takes `lang` so memoized tab titles recompute when the language changes.
const titleFor = (_lang: string, zh: string) => tr(zh);

export default function TabsLayout() {
  const { current } = useAthlete();
  const epoch = useSyncEpoch();
  const { lang } = useLang();
  const demo = current?.is_demo === 1;
  const screenLayout = useCallback(({ children }: { children: ReactElement }) => <Fragment key={`${epoch}:${lang}`}>{children}</Fragment>, [epoch, lang]);
  const screenOptions = useMemo(
    () => ({
      headerShown: demo,
      header: renderDemoHeader,
      headerShadowVisible: false,
      tabBarActiveTintColor: colors.accent,
      tabBarInactiveTintColor: colors.textMuted,
      tabBarStyle: TAB_BAR_STYLE,
      tabBarLabelStyle: TAB_BAR_LABEL_STYLE,
      sceneStyle: SCENE_STYLE,
    }),
    [demo],
  );
  const indexOptions = useMemo(() => ({ title: titleFor(lang, '首页'), tabBarIcon: renderHomeIcon }), [lang]);
  const trainOptions = useMemo(() => ({ title: titleFor(lang, '训练'), tabBarIcon: renderTrainIcon }), [lang]);
  const historyOptions = useMemo(() => ({ title: titleFor(lang, '历史'), tabBarIcon: renderHistoryIcon }), [lang]);
  const meOptions = useMemo(() => ({ title: titleFor(lang, '我的'), tabBarIcon: renderMeIcon }), [lang]);

  return (
    <Tabs screenLayout={screenLayout} screenOptions={screenOptions}>
      <Tabs.Screen name="index" options={indexOptions} />
      <Tabs.Screen name="train" options={trainOptions} />
      <Tabs.Screen name="history" options={historyOptions} />
      <Tabs.Screen name="me" options={meOptions} />
    </Tabs>
  );
}
