import { Tabs } from 'expo-router/tabs';
import { Fragment } from 'react';

import { DemoBanner } from '@/components/DemoBanner';
import { Icon } from '@/components/Icon';
import { tr } from '@/i18n';
import { useAthlete } from '@/state/athlete';
import { useLang } from '@/state/lang';
import { useOptionalSync } from '@/state/sync';
import { colors } from '@/theme';

export default function TabsLayout() {
  const { current } = useAthlete();
  const epoch = useOptionalSync()?.epoch ?? 0;
  const { lang } = useLang();
  const demo = current?.is_demo === 1;
  return (
    <Tabs
      screenLayout={({ children }) => <Fragment key={`${epoch}:${lang}`}>{children}</Fragment>}
      screenOptions={{
        headerShown: demo,
        header: () => <DemoBanner />,
        headerShadowVisible: false,
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textMuted,
        tabBarStyle: { backgroundColor: colors.tabBar, borderTopColor: colors.divider },
        tabBarLabelStyle: { fontSize: 11 },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen name="index" options={{ title: tr('首页'), tabBarIcon: ({ color }) => <Icon name="home" color={color} /> }} />
      <Tabs.Screen name="train" options={{ title: tr('训练'), tabBarIcon: ({ color }) => <Icon name="plan" color={color} /> }} />
      <Tabs.Screen name="history" options={{ title: tr('历史'), tabBarIcon: ({ color }) => <Icon name="trend" color={color} /> }} />
      <Tabs.Screen name="me" options={{ title: tr('我的'), tabBarIcon: ({ color }) => <Icon name="user" color={color} /> }} />
    </Tabs>
  );
}
