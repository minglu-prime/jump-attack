import { router } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Button, Empty } from '@/components/ui';
import { tr } from '@/i18n';
import { colors } from '@/theme';

/**
 * Fallback view for native-only routes (in-app camera, offline WebView pose/frame/bar analysis, and video export)
 * when opened directly by URL in the web app.
 */
export function WebUnsupported({
  title = tr('网页版暂不支持此功能'),
  hint = tr('这个页面需要手机端相机、本地视频分析或导出功能，请用 iPhone 的 Expo Go 打开。'),
}: {
  title?: string;
  hint?: string;
}) {
  function goBack() {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <View style={styles.body}>
        <Empty title={title} hint={hint} />
        <Button label={tr('返回')} accessibilityLabel={tr('返回')} variant="secondary" onPress={goBack} />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  body: { flex: 1, justifyContent: 'center', padding: 24, gap: 16 },
});
