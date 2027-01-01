import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatModelPrice,
  formatUsdAmount,
  getProviderDisplayStatus,
  getProviderKeyErrorText,
  precheckApiKey,
} from '../src/components/settings/aiSettingsUtils.ts';

const SAMPLE_CATALOG = [
  {
    type: 'anthropic-claude',
    name: 'Claude (Anthropic)',
    order: 1,
    capabilities: ['text'],
    cardLine1En: 'Text',
    cardLine1Vi: 'Văn bản',
    cardLine2En: 'Great for writing.',
    cardLine2Vi: 'Viết bài tốt.',
    keyPageUrl: 'https://console.anthropic.com/settings/keys',
    knownKeyPrefixes: ['sk-ant-'],
    dataNoticeEn: 'Direct to Anthropic.',
    dataNoticeVi: 'Trực tiếp tới Anthropic.',
    termsUrl: 'https://www.anthropic.com/legal/commercial-terms',
    recommendedModels: [],
  },
  {
    type: 'google-gemini',
    name: 'Google Gemini',
    order: 2,
    capabilities: ['text', 'image'],
    cardLine1En: 'Text and images',
    cardLine1Vi: 'Văn bản và hình ảnh',
    cardLine2En: 'One key for both.',
    cardLine2Vi: 'Một khóa dùng cho cả hai.',
    keyPageUrl: 'https://aistudio.google.com/apikey',
    knownKeyPrefixes: ['AIza', 'AQ.'],
    dataNoticeEn: 'Direct to Google.',
    dataNoticeVi: 'Trực tiếp tới Google.',
    termsUrl: 'https://ai.google.dev/gemini-api/terms',
    recommendedModels: [],
  },
  {
    type: 'openai',
    name: 'OpenAI (ChatGPT)',
    order: 3,
    capabilities: ['text', 'image'],
    cardLine1En: 'Text and images',
    cardLine1Vi: 'Văn bản và hình ảnh',
    cardLine2En: 'GPT models.',
    cardLine2Vi: 'Các mô hình GPT.',
    keyPageUrl: 'https://platform.openai.com/api-keys',
    knownKeyPrefixes: ['sk-proj-', 'sk-'],
    dataNoticeEn: 'Direct to OpenAI.',
    dataNoticeVi: 'Trực tiếp tới OpenAI.',
    termsUrl: 'https://openai.com/policies/business-terms/',
    recommendedModels: [],
  },
  {
    type: 'openrouter',
    name: 'OpenRouter',
    order: 4,
    capabilities: ['text'],
    cardLine1En: 'Text',
    cardLine1Vi: 'Văn bản',
    cardLine2En: 'Many labs.',
    cardLine2Vi: 'Nhiều hãng.',
    keyPageUrl: 'https://openrouter.ai/keys',
    knownKeyPrefixes: ['sk-or-'],
    dataNoticeEn: 'Via OpenRouter.',
    dataNoticeVi: 'Qua OpenRouter.',
    termsUrl: 'https://openrouter.ai/privacy',
    recommendedModels: [],
  },
];

test('precheckApiKey blocks emails, whitespace, and short strings, and compares longest prefix first', () => {
  const openai = SAMPLE_CATALOG[2];

  // Email -> blocked
  const emailRes = precheckApiKey('owner@shop.example.com', openai, SAMPLE_CATALOG, true);
  assert.equal(emailRes.status, 'blocked');
  assert.ok(emailRes.warningText?.includes('Nội dung này chưa được gửi đi đâu'));

  // Space -> blocked
  const spaceRes = precheckApiKey('sk-proj-abc def ghi jkl mno', openai, SAMPLE_CATALOG, true);
  assert.equal(spaceRes.status, 'blocked');

  // Too short -> blocked
  const shortRes = precheckApiKey('sk-short123', openai, SAMPLE_CATALOG, true);
  assert.equal(shortRes.status, 'blocked');

  // Longest prefix first: sk-ant- vs sk-
  const antOnOpenAi = precheckApiKey('sk-ant-api03-12345678901234567890', openai, SAMPLE_CATALOG, true);
  assert.equal(antOnOpenAi.status, 'other_provider');
  assert.equal(antOnOpenAi.otherProviderName, 'Claude (Anthropic)');
  assert.ok(antOnOpenAi.warningText?.includes('Đây là khóa Claude (Anthropic).'));

  // Longest prefix first: sk-or- vs sk-
  const orOnOpenAi = precheckApiKey('sk-or-v1-12345678901234567890', openai, SAMPLE_CATALOG, true);
  assert.equal(orOnOpenAi.status, 'other_provider');
  assert.equal(orOnOpenAi.otherProviderName, 'OpenRouter');

  // Unknown prefix >= 20 chars -> unknown_prefix (offers override button)
  const unk = precheckApiKey('customprefix-12345678901234567890', openai, SAMPLE_CATALOG, true);
  assert.equal(unk.status, 'unknown_prefix');

  // Matching prefix >= 20 chars -> ok
  const ok = precheckApiKey('sk-proj-12345678901234567890', openai, SAMPLE_CATALOG, true);
  assert.equal(ok.status, 'ok');

  // P3-2: Google Gemini accepts both AIza and AQ. prefixes
  const gemini = SAMPLE_CATALOG[1];
  assert.equal(precheckApiKey('AQ.Ab8RN612345678901234567890', gemini, SAMPLE_CATALOG, true).status, 'ok');
  assert.equal(precheckApiKey('AIzaSyA12345678901234567890', gemini, SAMPLE_CATALOG, true).status, 'ok');
});

test('formatUsdAmount and formatModelPrice respect vi and en locales (Amendment 1)', () => {
  assert.equal(formatUsdAmount(0.42, 'vi'), '0,42 USD');
  assert.equal(formatUsdAmount(0.42, 'en'), '0.42 USD');
  assert.equal(formatUsdAmount(0, 'vi'), '0 USD');

  assert.equal(
    formatModelPrice(
      { priceKnown: true, pricingModel: 'per_token', capabilities: ['text'], inputUsdPer1M: 1.5, outputUsdPer1M: 7.5 },
      true
    ),
    'Vào 1,5 USD · Ra 7,5 USD / 1 triệu token'
  );
  assert.equal(
    formatModelPrice(
      { priceKnown: true, pricingModel: 'per_token', capabilities: ['text'], inputUsdPer1M: 1.5, outputUsdPer1M: 7.5 },
      false
    ),
    'In 1.5 USD · Out 7.5 USD / 1M tokens'
  );
  assert.equal(
    formatModelPrice(
      { priceKnown: true, pricingModel: 'per_image', capabilities: ['image'], imageUsdPerImage: 0.0336 },
      true
    ),
    '0,0336 USD mỗi ảnh'
  );
  assert.equal(
    formatModelPrice(
      { priceKnown: true, pricingModel: 'image_tokens', capabilities: ['image'] },
      true
    ),
    'Khoảng 0,032 USD mỗi ảnh (1:1)'
  );
  assert.equal(
    formatModelPrice({ priceKnown: false, capabilities: ['text'] }, true),
    'Chưa có giá'
  );

  // R1-6: NO_PERMISSION names both key permission and server region
  const permVi = getProviderKeyErrorText('NO_PERMISSION', 'Claude', true);
  assert.ok(permVi.includes('quyền') && permVi.includes('khu vực'));
  const permEn = getProviderKeyErrorText('NO_PERMISSION', 'Claude', false);
  assert.ok(permEn.toLowerCase().includes('permission') && permEn.toLowerCase().includes('region'));
});

test('getProviderDisplayStatus maps all five states accurately', () => {
  const base = {
    id: 'p1',
    providerType: 'openai',
    displayName: 'OpenAI',
    builtIn: false,
    requiresApiKey: true,
    enabled: true,
    capabilities: ['text'],
    officialHost: 'https://api.openai.com',
    keyLast4: '7K2f',
    keySetAt: '2027-01-01T00:00:00Z',
    lastTestedAt: '2027-01-01T00:00:00Z',
    lastTestStatus: 'ok',
    lastTestErrorCode: null,
    isFreeTierKey: false,
    dataNotice: { termsUrl: '', summaryEn: '', summaryVi: '' },
  };
  assert.equal(getProviderDisplayStatus(base, 2), 'active');
  assert.equal(getProviderDisplayStatus(base, 0), 'no_models');
  assert.equal(getProviderDisplayStatus({ ...base, enabled: false }, 2), 'paused');
  assert.equal(getProviderDisplayStatus({ ...base, lastTestStatus: 'error' }, 2), 'rejected');
  assert.equal(getProviderDisplayStatus({ ...base, lastTestStatus: 'key_unreadable' }, 2), 'reenter_key');
});

