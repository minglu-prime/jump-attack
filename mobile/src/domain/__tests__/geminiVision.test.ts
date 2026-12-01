import { setLang } from '@/i18n';

import {
  GEMINI_VISION_MODEL,
  buildVisionRequest,
  parseInteractionJson,
  parseRecoveryVision,
  parseVbtVision,
  validateGeminiKey,
} from '../geminiVision';

afterEach(() => setLang('zh'));

describe('validateGeminiKey', () => {
  it('accepts a plausible Gemini API key and trims whitespace', () => {
    expect(validateGeminiKey('  AIzaSyA1234567890_abcdef-1234567890  ')).toEqual({
      ok: true,
      key: 'AIzaSyA1234567890_abcdef-1234567890',
    });
  });

  it('rejects empty or malformed keys with a clear message', () => {
    expect(validateGeminiKey('   ')).toEqual({ ok: false, problem: expect.stringContaining('API Key') });
    expect(validateGeminiKey('short')).toEqual({ ok: false, problem: expect.stringContaining('API Key') });
    expect(validateGeminiKey('AIza has spaces 12345678901234567890')).toEqual({
      ok: false,
      problem: expect.stringContaining('API Key'),
    });
  });
});

describe('buildVisionRequest & parseInteractionJson', () => {
  it('builds a stateless Gemini 4 Hydrogen Interactions request with structured JSON output', () => {
    const req = buildVisionRequest('recovery', { base64: 'YWJj', mimeType: 'image/png' });
    expect(req.model).toBe(GEMINI_VISION_MODEL);
    expect(req.model).toBe('gemini-4-hydrogen');
    expect(req.store).toBe(false);
    expect(req.input).toEqual([
      { type: 'text', text: expect.any(String) },
      { type: 'image', data: 'YWJj', mime_type: 'image/png' },
    ]);
    expect(req.response_format).toMatchObject({
      type: 'text',
      mime_type: 'application/json',
      schema: { type: 'object' },
    });
  });

  it('extracts JSON from the trailing model_output step of an Interactions response', () => {
    const raw = {
      id: 'v1_123',
      status: 'completed',
      steps: [
        { type: 'thought', signature: 'sig' },
        {
          type: 'model_output',
          content: [{ type: 'text', text: '{"hrv_ms":64,"rhr_bpm":51,"sleep_hours":7.5}' }],
        },
      ],
    };
    expect(parseInteractionJson(raw)).toEqual({
      ok: true,
      data: { hrv_ms: 64, rhr_bpm: 51, sleep_hours: 7.5 },
    });
  });

  it('surfaces API error payloads or incomplete interactions without silent fallback', () => {
    expect(parseInteractionJson({ error: { message: 'API key not valid.' } })).toEqual({
      ok: false,
      problem: expect.stringContaining('API key not valid.'),
    });
    expect(parseInteractionJson({ status: 'failed', steps: [] })).toEqual({
      ok: false,
      problem: expect.any(String),
    });
    expect(
      parseInteractionJson({
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'not-json' }] }],
      }),
    ).toEqual({
      ok: false,
      problem: expect.any(String),
    });
  });
});

describe('parseRecoveryVision', () => {
  it('rounds extracted recovery metrics to metric precision and keeps valid values', () => {
    const res = parseRecoveryVision({
      hrv_ms: 62.6,
      rhr_bpm: 48.2,
      sleep_hours: 7.44,
      resp_rpm: 14.26,
    });
    expect(res).toEqual({
      ok: true,
      values: { hrv: 63, rhr: 48, sleep: 7.4, resp: 14.3 },
      problems: [],
    });
  });

  it('drops out-of-range numbers into problems and keeps valid ones', () => {
    const res = parseRecoveryVision({ hrv_ms: 58, rhr_bpm: 400, sleep_hours: null });
    expect(res).toEqual({
      ok: true,
      values: { hrv: 58 },
      problems: [expect.stringContaining('静息心率')],
    });
  });

  it('returns an error when the screenshot holds no recovery numbers', () => {
    expect(parseRecoveryVision({})).toEqual({
      ok: false,
      problem: expect.stringContaining('没认出恢复数据'),
    });
  });
});

describe('parseVbtVision', () => {
  it('extracts load, per-rep velocities, and fastest velocity for a multi-rep VBT screenshot', () => {
    const res = parseVbtVision('vbt_squat', {
      load_kg: 110,
      reps: 3,
      rep_velocities: [0.64, 0.61, 0.57],
    });
    expect(res).toEqual({
      ok: true,
      set: {
        load: 110,
        reps: 3,
        repV: [0.64, 0.61, 0.57],
        velocityText: '0.64 0.61 0.57',
      },
      problems: [],
    });
  });

  it('handles a single mean velocity when individual reps are not shown', () => {
    const res = parseVbtVision('vbt_squat', {
      load_kg: 120,
      reps: 2,
      mean_velocity: 0.524,
    });
    expect(res).toEqual({
      ok: true,
      set: {
        load: 120,
        reps: 2,
        repV: [0.52],
        velocityText: '0.52',
      },
      problems: [],
    });
  });

  it('rejects impossible velocities or empty screenshots', () => {
    expect(parseVbtVision('vbt_squat', { load_kg: 100, rep_velocities: [9.5] })).toEqual({
      ok: false,
      problem: expect.any(String),
    });
    expect(parseVbtVision('vbt_squat', {})).toEqual({
      ok: false,
      problem: expect.stringContaining('没认出测速读数'),
    });
  });
});
