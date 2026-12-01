import { tr } from '@/i18n';

import { manualProblem } from './entry';
import { getMetric } from './metrics';
import { RECOVERY_CODES, type RecoveryKey } from './recovery';

/** Current Gemini 4 multimodal model for fast, accurate structured vision extraction. */
export const GEMINI_VISION_MODEL = 'gemini-4-hydrogen';

export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';

export type VisionKind = 'recovery' | 'vbt';

export type VisionImage = {
  base64: string;
  mimeType: string;
};

export type ValidatedKey = { ok: true; key: string } | { ok: false; problem: string };

/** Checks that a pasted Gemini API key looks plausible before saving or calling the API. */
export function validateGeminiKey(raw: string): ValidatedKey {
  const key = raw.trim();
  if (!key) {
    return { ok: false, problem: tr('请先输入 Gemini API Key。') };
  }
  if (key.length < 20 || /\s/.test(key)) {
    return { ok: false, problem: tr('API Key 格式不对，请检查有没有多粘空格或漏掉字符。') };
  }
  return { ok: true, key };
}

const RECOVERY_SCHEMA = {
  type: 'object',
  properties: {
    hrv_ms: {
      type: 'number',
      description: 'Heart rate variability (HRV / SDNN / RMSSD) in milliseconds, if shown on screen.',
    },
    rhr_bpm: {
      type: 'number',
      description: 'Resting heart rate (RHR) in beats per minute, if shown on screen.',
    },
    sleep_hours: {
      type: 'number',
      description: 'Total actual sleep duration converted to decimal hours (e.g. 7h 30m -> 7.5), if shown on screen.',
    },
    resp_rpm: {
      type: 'number',
      description: 'Respiratory / breathing rate in breaths per minute, if shown on screen.',
    },
  },
} as const;

const VBT_SCHEMA = {
  type: 'object',
  properties: {
    load_kg: {
      type: 'number',
      description: 'Barbell load in kilograms (convert lb to kg by dividing by 2.20462 if shown in lb).',
    },
    reps: {
      type: 'integer',
      description: 'Number of repetitions in the set, if shown.',
    },
    rep_velocities: {
      type: 'array',
      items: { type: 'number' },
      description: 'Mean concentric velocity of each repetition in m/s in chronological order, if per-rep speeds are shown.',
    },
    mean_velocity: {
      type: 'number',
      description: 'Set mean concentric velocity in m/s when individual rep speeds are not listed.',
    },
  },
} as const;

const RECOVERY_PROMPT =
  'Extract today or latest recovery metrics visible in this health/wearable screenshot (Apple Health, Garmin, Oura, Whoop, Coros, Huawei, Xiaomi, etc.). ' +
  'Convert sleep duration to decimal hours (for example 7 hr 24 min = 7.4). Omit any field that is not clearly visible in the image; never guess.';

const VBT_PROMPT =
  'Extract the barbell set metrics from this velocity-based training (VBT) app or linear transducer display screenshot (VBTgo, GymAware, Vitruve, Enode, Perch, RepOne, etc.). ' +
  'Read mean concentric velocity (Mean V / MV) in m/s for every rep in order when listed, or the set mean velocity if only one speed is shown. ' +
  'If weight is in lb/lbs, convert it to kg. Omit any field that is not clearly visible; never guess.';

export type InteractionsRequestBody = {
  model: string;
  store: boolean;
  input: ({ type: 'text'; text: string } | { type: 'image'; data: string; mime_type: string })[];
  response_format: {
    type: 'text';
    mime_type: 'application/json';
    schema: Record<string, unknown>;
  };
};

/** Builds a stateless Interactions API request (`store: false`) with strict JSON Schema output. */
export function buildVisionRequest(kind: VisionKind, image: VisionImage): InteractionsRequestBody {
  const mime = image.mimeType && image.mimeType.startsWith('image/') ? image.mimeType : 'image/jpeg';
  return {
    model: GEMINI_VISION_MODEL,
    store: false,
    input: [
      { type: 'text', text: kind === 'recovery' ? RECOVERY_PROMPT : VBT_PROMPT },
      { type: 'image', data: image.base64, mime_type: mime },
    ],
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: kind === 'recovery' ? RECOVERY_SCHEMA : VBT_SCHEMA,
    },
  };
}

export type ParsedJson = { ok: true; data: Record<string, unknown> } | { ok: false; problem: string };

/** Reads the structured JSON object from a raw REST `/v1/interactions` response or error body. */
export function parseInteractionJson(raw: unknown): ParsedJson {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, problem: tr('Gemini 返回了空响应，请稍后再试。') };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.error && typeof obj.error === 'object') {
    const msg = (obj.error as Record<string, unknown>).message;
    return {
      ok: false,
      problem: typeof msg === 'string' && msg.trim() ? msg.trim() : tr('Gemini 接口返回错误，请检查 API Key 或网络。'),
    };
  }
  if (typeof obj.status === 'string' && obj.status !== 'completed') {
    return { ok: false, problem: tr('识读未完成（状态：{status}），请换张清晰的截图再试。', { status: obj.status }) };
  }
  const steps = Array.isArray(obj.steps) ? obj.steps : [];
  const texts: string[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i] as Record<string, unknown> | null;
    if (!step || step.type !== 'model_output') continue;
    const content = Array.isArray(step.content) ? step.content : [];
    for (const part of content) {
      const p = part as Record<string, unknown> | null;
      if (p?.type === 'text' && typeof p.text === 'string') texts.push(p.text);
    }
    if (texts.length > 0) break;
  }
  const joined = texts.join('').trim();
  if (!joined) {
    return { ok: false, problem: tr('没有收到识读结果，请确认图片清晰后再试。') };
  }
  try {
    const parsed: unknown = JSON.parse(joined);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, problem: tr('识读结果格式异常，请重试。') };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, problem: tr('无法解析识读结果，请重试。') };
  }
}

const round = (v: number, decimals: number) => Math.round(v * 10 ** decimals) / 10 ** decimals;

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export type RecoveryVisionResult =
  | { ok: true; values: Partial<Record<RecoveryKey, number>>; problems: string[] }
  | { ok: false; problem: string };

const RECOVERY_FIELDS: [RecoveryKey, string][] = [
  ['hrv', 'hrv_ms'],
  ['rhr', 'rhr_bpm'],
  ['sleep', 'sleep_hours'],
  ['resp', 'resp_rpm'],
];

/** Validates and rounds recovery numbers extracted by Gemini against each metric's domain bounds. */
export function parseRecoveryVision(data: Record<string, unknown>): RecoveryVisionResult {
  const values: Partial<Record<RecoveryKey, number>> = {};
  const problems: string[] = [];

  for (const [key, field] of RECOVERY_FIELDS) {
    const raw = finite(data[field]);
    if (raw == null) continue;
    const def = getMetric(RECOVERY_CODES[key])!;
    const v = round(raw, def.decimals);
    const problem = manualProblem(def, v);
    if (problem) problems.push(problem);
    else values[key] = v;
  }

  if (Object.keys(values).length === 0) {
    return {
      ok: false,
      problem: problems[0] ?? tr('这张图里没认出恢复数据（HRV、静息心率、睡眠或呼吸频率）。'),
    };
  }
  return { ok: true, values, problems };
}

export type VbtVisionSet = {
  load: number | null;
  reps: number | null;
  repV: number[];
  velocityText: string;
};

export type VbtVisionResult = { ok: true; set: VbtVisionSet; problems: string[] } | { ok: false; problem: string };

/** Validates load, reps, and velocities extracted by Gemini for a VBT lift. */
export function parseVbtVision(liftCode: string, data: Record<string, unknown>): VbtVisionResult {
  const def = getMetric(liftCode);
  if (!def) return { ok: false, problem: tr('找不到这个动作') };

  const problems: string[] = [];
  let load: number | null = null;
  const rawLoad = finite(data.load_kg);
  if (rawLoad != null) {
    const roundedLoad = round(rawLoad, 1);
    if (roundedLoad >= 0 && roundedLoad <= 400) load = roundedLoad;
    else problems.push(tr('重量一般在 0–400 kg，检查一下识读数字'));
  }

  const rawList = Array.isArray(data.rep_velocities) ? data.rep_velocities.map(finite).filter((x): x is number => x != null) : [];
  const rawMean = finite(data.mean_velocity);
  const candidates = rawList.length > 0 ? rawList : rawMean != null ? [rawMean] : [];

  const repV: number[] = [];
  for (const c of candidates) {
    const v = round(c, def.decimals);
    const p = manualProblem(def, v);
    if (p) problems.push(p);
    else repV.push(v);
  }

  let reps: number | null = null;
  const rawReps = finite(data.reps);
  if (repV.length > 1) {
    reps = repV.length;
  } else if (rawReps != null) {
    const n = Math.round(rawReps);
    if (n >= 1 && n <= 50) reps = n;
  }

  if (repV.length === 0 && load == null) {
    return {
      ok: false,
      problem: problems[0] ?? tr('这张图里没认出测速读数（重量或平均速度）。'),
    };
  }
  if (repV.length === 0 && problems.length > 0) {
    return { ok: false, problem: problems[0] };
  }

  return {
    ok: true,
    set: {
      load,
      reps,
      repV,
      velocityText: repV.map((x) => String(x)).join(' '),
    },
    problems,
  };
}
