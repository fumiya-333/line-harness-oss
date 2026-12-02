/**
 * Form definitions whose LIFF rendering must stay byte-for-byte identical to
 * 9c089f1 (before showIf) whenever showIf does not take effect. The expected
 * HTML in ./legacy-render-9c089f1.ts was produced by rendering exactly these
 * definitions with apps/worker/src/client/form.ts at commit 9c089f1 in jsdom.
 *
 * They include stored definitions the old API accepted but the SDK type does
 * not describe: fields without a `name`, a non-string `name`, and quotes in
 * labels / placeholders / options.
 */
const common = {
  id: 'form-1',
  name: '個別相談フォーム',
  description: '説明 "引用" <b>tag</b>',
  isActive: true,
  hideProfile: true,
  webhookGateId: null,
  onSubmitMessageContent: null,
  onSubmitWebhookFailMessage: null,
  consultationWebinarSlug: null,
};

const oldStyleFields = [
  { name: 'full_name', label: 'お名前 "様"', type: 'text', required: true, placeholder: '例: "山田"' },
  { label: '備考', type: 'text' }, // no name (accepted by the old API)
  { name: null, label: '番号', type: 'number' }, // non-string name
  { name: 'email', label: 'メール', type: 'email' },
  { name: 'tel', label: '電話', type: 'tel', placeholder: '090-...' },
  { name: 'plan', label: 'プラン', type: 'select', required: true, options: ['A"B', 'C & D', '<E>'] },
  { name: 'topic', label: '相談テーマ', type: 'radio', columns: 2, options: ['AI活用', 'プログラミング'] },
  { name: 'tags', label: 'タグ', type: 'checkbox', options: ['x', 'y "z"'] },
  { name: 'memo', label: 'メモ', type: 'textarea', placeholder: 'ご自由に' },
  { name: 'date', label: '希望日', type: 'date' },
];

export const LEGACY_RENDER_FORMS = {
  /** One-page form without showIf, with fields the SDK type does not describe. */
  onePagePlain: { ...common, fields: oldStyleFields, hasSubmitWebhook: false, webhookOrigin: null },

  /**
   * A form with showIf where the server says it does not take effect
   * (e.g. a webinar CTA links it): rendered exactly as 9c089f1 rendered it.
   */
  onePageShowIfOff: {
    ...common,
    fields: [
      ...oldStyleFields,
      { name: 'ai_tools', label: 'AIツール', type: 'text', required: true, showIf: { field: 'topic', in: ['AI活用'] } },
      { label: '無名の条件付き', type: 'text', showIf: { field: 'topic', in: ['AI活用'] } },
    ],
    hasSubmitWebhook: false,
    webhookOrigin: null,
  },

  /**
   * Stored showIf definitions that fail today's save-time check, so the
   * server keeps showIf off (DA round 7): they must render as in 9c089f1.
   */
  invalidNamelessAndUndefined: {
    ...common,
    fields: [
      { name: 'topic', label: '相談テーマ', type: 'radio', options: ['AI活用', 'プログラミング'] },
      { label: '名前なし', type: 'text' },
      { name: 'undefined', label: 'undefined という名前', type: 'checkbox', options: ['a', 'b'], showIf: { field: 'topic', in: ['AI活用'] } },
    ],
    hasSubmitWebhook: false,
    webhookOrigin: null,
  },
  invalidXUsernameRadio: {
    ...common,
    fields: [
      { name: 'x_username', label: 'X ID', type: 'radio', required: true, options: ['alice', 'bob'] },
      { name: 'note', label: 'メモ', type: 'text', showIf: { field: 'x_username', in: ['alice'] } },
    ],
    hasSubmitWebhook: false,
    webhookOrigin: null,
  },
  invalidBlankOption: {
    ...common,
    fields: [
      { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', ' '] },
      { name: 'ai_tools', label: 'AIツール', type: 'text', required: true, showIf: { field: 'topic', in: ['AI活用'] } },
    ],
    hasSubmitWebhook: false,
    webhookOrigin: null,
  },

  /** Two-page X-Link form (webhook + x_username). */
  twoPage: {
    ...common,
    fields: [...oldStyleFields, { name: 'x_username', label: 'X ID', type: 'text', required: true }],
    hasSubmitWebhook: true,
    webhookOrigin: null,
  },
} as const;

export type LegacyRenderFormKey = keyof typeof LEGACY_RENDER_FORMS;
