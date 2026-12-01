import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Button, Card, LoadFailed, Loading } from '@/components/ui';
import { GEMINI_VISION_MODEL, validateGeminiKey } from '@/domain/geminiVision';
import { tr } from '@/i18n';
import { getGeminiKey, hasVisionConsent, maskGeminiKey, setGeminiKey, setVisionConsent } from '@/state/gemini';
import { colors, fonts, text } from '@/theme';

/** Local-only Gemini API key and privacy controls for screenshot import in Recovery and VBT. */
export default function GeminiSettings() {
  const [storedKey, setStoredKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [consent, setConsent] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);

  const load = useCallback(() => {
    Promise.all([getGeminiKey(), hasVisionConsent()]).then(
      ([k, c]) => {
        setStoredKey(k);
        setConsent(c);
        setLoaded(true);
        setError(null);
      },
      (e) => setError(String(e)),
    );
  }, []);

  useFocusEffect(load);

  const check = draft.trim() ? validateGeminiKey(draft) : null;

  async function save() {
    if (!check || !check.ok) return;
    setSaving(true);
    try {
      await setGeminiKey(check.key);
      setStoredKey(check.key);
      setDraft('');
      setJustSaved(true);
    } catch (e) {
      Alert.alert(tr('保存失败'), String(e));
    } finally {
      setSaving(false);
    }
  }

  function confirmClear() {
    Alert.alert(tr('删除 API Key？'), tr('删除后这台设备上不再保留你的 Gemini API Key，截图识读功能会停用。'), [
      { text: tr('取消'), style: 'cancel' },
      {
        text: tr('删除'),
        style: 'destructive',
        onPress: async () => {
          await setGeminiKey(null);
          setStoredKey(null);
          setJustSaved(false);
        },
      },
    ]);
  }

  async function withdraw() {
    await setVisionConsent(false);
    setConsent(false);
  }

  if (error) {
    return (
      <SafeAreaView style={styles.screen} edges={['bottom']}>
        <LoadFailed title={tr('设置没加载出来')} error={error} onRetry={load} />
      </SafeAreaView>
    );
  }
  if (!loaded) {
    return (
      <SafeAreaView style={styles.screen} edges={['bottom']}>
        <Loading />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.screen} edges={['bottom']}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={text.body}>
            {tr('在「恢复」或「VBT」页面选一张健康 App、运动手表或测速软件的截图，自动识读数字并填进表单，省去来回切屏手抄。')}
          </Text>

          <Card style={{ gap: 10 }}>
            <Text style={text.section}>{tr('API Key')}</Text>
            <Text style={text.body}>
              {storedKey ? tr('当前已配置：{masked}', { masked: maskGeminiKey(storedKey) }) : tr('还没配置 API Key')}
            </Text>
            <Text style={text.caption}>
              {tr('在 Google AI Studio（aistudio.google.com）免费申请一把 Key 粘贴到下面。调用模型为 {model}，费用和额度走你自己的账号。', {
                model: GEMINI_VISION_MODEL,
              })}
            </Text>
            <TextInput
              accessibilityLabel="Gemini API Key"
              value={draft}
              onChangeText={(t) => {
                setDraft(t);
                setJustSaved(false);
              }}
              placeholder={storedKey ? tr('粘贴新的 API Key 以替换') : 'AIza...'}
              placeholderTextColor={colors.textFaint}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
              style={styles.input}
            />
            {check && !check.ok && <Text style={styles.problem}>{check.problem}</Text>}
            {justSaved && !draft.trim() && <Text style={styles.saved}>{tr('已保存在本机')}</Text>}
            <Button
              label={justSaved && !draft.trim() ? tr('已保存') : tr('保存 Key')}
              onPress={save}
              busy={saving}
              disabled={!check || !check.ok}
            />
            {storedKey && <Button label={tr('删除已保存的 Key')} variant="ghost" onPress={confirmClear} />}
          </Card>

          <Card style={{ gap: 8 }}>
            <Text style={text.section}>{tr('隐私与边界')}</Text>
            <Text style={text.caption}>
              {tr('· Key 只存在这台设备的本地存储里，不会随云端同步或导出文件上传。\n· 只有你主动点「从截图识读」并选图后，才会把那一张图发给 Gemini，且每次请求都带 store: false（不在服务端留存记录）。\n· 识读结果只预填输入框，不自动入库，也不会绕过真机验证改你的扣篮诊断。')}
            </Text>
            <Text style={text.caption}>
              {consent ? tr('你已同意发送选中的截图进行识读。') : tr('第一次用截图识读时会先弹窗询问你的同意。')}
            </Text>
            {consent && <Button label={tr('撤回截图识读同意')} variant="ghost" onPress={withdraw} />}
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 12 },
  input: {
    height: 48,
    borderRadius: 12,
    backgroundColor: colors.surfaceRaised,
    color: colors.text,
    fontFamily: fonts.numeric,
    paddingHorizontal: 14,
    fontSize: 15,
  },
  problem: { color: colors.warn, fontSize: 13 },
  saved: { color: colors.good, fontSize: 13 },
});
