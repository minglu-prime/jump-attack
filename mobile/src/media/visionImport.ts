import * as ImagePicker from 'expo-image-picker';
import { router } from 'expo-router';
import { Alert } from 'react-native';

import {
  buildVisionRequest,
  GEMINI_INTERACTIONS_URL,
  parseInteractionJson,
  type VisionKind,
} from '@/domain/geminiVision';
import { tr } from '@/i18n';
import {
  getGeminiKey,
  hasVisionConsent,
  setVisionConsent,
  VISION_CONSENT_TITLE,
  visionConsentText,
} from '@/state/gemini';

function askVisionConsent(): Promise<boolean> {
  return new Promise((resolve) =>
    Alert.alert(tr(VISION_CONSENT_TITLE), visionConsentText(), [
      { text: tr('取消'), style: 'cancel', onPress: () => resolve(false) },
      { text: tr('同意并识别'), onPress: () => resolve(true) },
    ]),
  );
}

export type PickedVisionOutcome =
  | { status: 'canceled' }
  | { status: 'ok'; data: Record<string, unknown> }
  | { status: 'error'; problem: string };

/**
 * Checks API key and user consent, opens the photo library for one screenshot, and calls Gemini Interactions API
 * (`store: false`) to extract structured JSON. Returns `'canceled'` when the user dismisses any step.
 */
export async function pickAndReadScreenshot(kind: VisionKind): Promise<PickedVisionOutcome> {
  const apiKey = await getGeminiKey();
  if (!apiKey) {
    Alert.alert(tr('先填 Gemini API Key'), tr('在「我的 → AI 截图识读」填入你自己的 Gemini API Key 后，就能从截图自动读取数字。'), [
      { text: tr('取消'), style: 'cancel' },
      { text: tr('去设置'), onPress: () => router.push('/gemini') },
    ]);
    return { status: 'canceled' };
  }

  if (!(await hasVisionConsent())) {
    if (!(await askVisionConsent())) return { status: 'canceled' };
    await setVisionConsent(true);
  }

  const picked = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    base64: true,
    quality: 0.85,
  });
  if (picked.canceled || !picked.assets?.[0]) return { status: 'canceled' };

  const asset = picked.assets[0];
  if (!asset.base64) {
    return { status: 'error', problem: tr('没能读取这张图片的内容，请换一张截图再试。') };
  }

  const body = buildVisionRequest(kind, {
    base64: asset.base64,
    mimeType: asset.mimeType ?? 'image/jpeg',
  });

  const VISION_TIMEOUT_MS = 25_000;
  let raw: unknown;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = controller
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, VISION_TIMEOUT_MS)
    : null;
  try {
    const res = await fetch(GEMINI_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    raw = await res.json().catch(() => null);
    if (!res.ok) {
      const parsedErr = parseInteractionJson(raw);
      return {
        status: 'error',
        problem: !parsedErr.ok ? parsedErr.problem : tr('请求失败（HTTP {status}），请检查 API Key 或网络。', { status: res.status }),
      };
    }
  } catch (e) {
    return {
      status: 'error',
      problem: tr('网络连接失败：{e}', { e: timedOut ? 'timeout (25s)' : e instanceof Error ? e.message : String(e) }),
    };
  } finally {
    if (timer != null) clearTimeout(timer);
  }

  const parsed = parseInteractionJson(raw);
  if (!parsed.ok) return { status: 'error', problem: parsed.problem };
  return { status: 'ok', data: parsed.data };
}
