import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

const mocks = vi.hoisted(() => ({
  getFormById: vi.fn(),
  createForm: vi.fn(),
  updateForm: vi.fn(),
  isFormUsedByWebinar: vi.fn(),
  getFriendByLineUserId: vi.fn(),
  getFriendById: vi.fn(),
  createFormSubmission: vi.fn(),
  verifyCallerLineUserId: vi.fn(),
  getLineAccountById: vi.fn(),
  dispatchLineProxyLocally: vi.fn(),
}));

vi.mock('@line-crm/db', () => ({
  getForms: vi.fn(),
  getFormsWithStats: vi.fn(),
  getFormById: mocks.getFormById,
  createForm: mocks.createForm,
  updateForm: mocks.updateForm,
  isFormUsedByWebinar: mocks.isFormUsedByWebinar,
  deleteForm: vi.fn(),
  getFormSubmissions: vi.fn(),
  createFormSubmission: mocks.createFormSubmission,
  getFriendByLineUserId: mocks.getFriendByLineUserId,
  getFriendById: mocks.getFriendById,
  getTrackedLinkById: vi.fn(),
  getMessageTemplateById: vi.fn(),
  getLineAccountById: mocks.getLineAccountById,
  resolveDefaultLineAccount: vi.fn(async () => null),
  enrollFriendInScenario: vi.fn(),
  jstNow: vi.fn(() => '2026-08-04T12:00:00+09:00'),
}));

vi.mock('../services/liff-auth.js', () => ({
  verifyCallerLineUserId: mocks.verifyCallerLineUserId,
}));

vi.mock('../services/friend-tag-attach.js', () => ({
  attachTagAndFireSideEffects: vi.fn(),
}));

vi.mock('../services/local-line-proxy.js', () => ({
  dispatchLineProxyLocally: mocks.dispatchLineProxyLocally,
}));

vi.mock('../services/activity-mileage.js', () => ({
  awardActivityMileage: vi.fn(async () => undefined),
}));

import { forms } from './forms.js';
import { canonicalJson } from '../lib/form-visibility.js';

// 個別相談フォーム: 相談テーマで「AI活用」を選んだらプログラミングの項目は出さない。
const consultationFields = [
  { name: 'name', label: 'お名前', type: 'text', required: true },
  {
    name: 'topic',
    label: '相談テーマ',
    type: 'radio',
    required: true,
    options: ['AI活用', 'プログラミング'],
  },
  {
    name: 'ai_tools',
    label: '使っているAIツール',
    type: 'text',
    required: true,
    showIf: { field: 'topic', in: ['AI活用'] },
  },
  {
    name: 'language',
    label: '学びたい言語',
    type: 'select',
    required: true,
    options: ['Python', 'JavaScript'],
    showIf: { field: 'topic', in: ['プログラミング'] },
  },
];

const baseForm = {
  id: 'form-1',
  name: '個別相談フォーム',
  description: null,
  fields: JSON.stringify(consultationFields),
  on_submit_tag_id: null,
  on_submit_scenario_id: null,
  on_submit_message_type: null,
  on_submit_message_content: null,
  on_submit_webhook_url: null,
  on_submit_webhook_headers: null,
  on_submit_webhook_fail_message: null,
  save_to_metadata: 1,
  is_active: 1,
  submit_count: 0,
  og_title: null,
  og_description: null,
  og_image_url: null,
  created_at: '2026-01-01T00:00:00+09:00',
  updated_at: '2026-08-01T00:00:00+09:00',
};

// line_user_id is set so the submit reply goes all the way through the
// Harness proxy (the reply is built from submissionData).
const friend = {
  id: 'friend-real',
  line_user_id: 'U-real',
  line_account_id: null,
  display_name: 'Real User',
  metadata: JSON.stringify({ existing: true }),
};

function env() {
  const run = vi.fn(async () => ({ success: true }));
  const first = vi.fn(async () => null as { slug: string } | null);
  const bind = vi.fn((..._args: unknown[]) => ({ run, first }));
  const prepare = vi.fn((_sql: string) => ({ bind }));
  return {
    bindings: {
      DB: { prepare } as unknown as D1Database,
      LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
      LINE_LOGIN_CHANNEL_ID: 'login-channel',
      WORKER_URL: 'https://worker.example.test',
    } as Env['Bindings'],
    prepare,
    bind,
    first,
  };
}

function app(asAdmin = false) {
  const a = new Hono<Env>();
  if (asAdmin) {
    a.use('/api/forms/*', async (c, next) => {
      c.set('staff', { id: 'owner-1', name: 'Owner', role: 'owner' });
      return next();
    });
    a.use('/api/forms', async (c, next) => {
      c.set('staff', { id: 'owner-1', name: 'Owner', role: 'owner' });
      return next();
    });
  }
  a.route('/', forms);
  return a;
}

/** The mark the public GET hands to a LIFF screen right now. */
async function currentFormVersion(bindings: Env['Bindings']): Promise<string> {
  const res = await app().request('/api/forms/form-1', {}, bindings);
  return ((await res.json()) as { data: { formVersion: string } }).data.formVersion;
}

/** POST submit. Like a LIFF screen opened just now, it sends the current formVersion. */
async function submit(
  bindings: Env['Bindings'],
  data: Record<string, unknown>,
  formVersion?: string | null,
) {
  const mark = formVersion === undefined ? await currentFormVersion(bindings) : formVersion;
  return app().request('/api/forms/form-1/submit', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid-line-id-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(mark === null ? { data } : { data, formVersion: mark }),
  }, bindings);
}

function partial(bindings: Env['Bindings'], data: Record<string, unknown>) {
  return app().request('/api/forms/form-1/partial', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid-line-id-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data }),
  }, bindings);
}

/** The JSON written to friends.metadata (first bind argument of the UPDATE). */
function metadataWrites(bind: ReturnType<typeof vi.fn>): Record<string, unknown>[] {
  return bind.mock.calls
    .filter((args) => typeof args[0] === 'string' && (args[0] as string).includes('"existing"'))
    .map((args) => JSON.parse(args[0] as string) as Record<string, unknown>);
}

/** The LINE push body sent through the Harness proxy for the submit reply. */
async function replyPushBody(): Promise<string> {
  expect(mocks.dispatchLineProxyLocally).toHaveBeenCalledOnce();
  const request = mocks.dispatchLineProxyLocally.mock.calls[0][0] as Request;
  expect(request.url).toBe('http://localhost/line-api/v2/bot/message/push');
  return request.text();
}

function savedSubmission(): Record<string, unknown> {
  expect(mocks.createFormSubmission).toHaveBeenCalledOnce();
  const input = mocks.createFormSubmission.mock.calls[0][1] as { data: string };
  return JSON.parse(input.data) as Record<string, unknown>;
}

beforeEach(() => {
  mocks.getFormById.mockResolvedValue({ ...baseForm });
  mocks.isFormUsedByWebinar.mockResolvedValue(false);
  // Default: updateForm (unconditional, as in 9c089f1) applies the
  // camelCase updates the route passes; only `fields` / `name` matter here.
  mocks.updateForm.mockImplementation(
    async (_db: unknown, _id: string, updates: Record<string, unknown>) => ({
      ...baseForm,
      ...('fields' in updates ? { fields: updates.fields } : {}),
      ...('name' in updates ? { name: updates.name } : {}),
    }),
  );
  mocks.verifyCallerLineUserId.mockResolvedValue('line-real');
  mocks.getFriendByLineUserId.mockResolvedValue({ ...friend });
  mocks.getFriendById.mockResolvedValue({ ...friend });
  mocks.createFormSubmission.mockImplementation(async (_db, input) => ({
    id: 'submission-1',
    form_id: input.formId,
    friend_id: input.friendId,
    data: input.data,
    created_at: '2026-08-04T12:00:00+09:00',
  }));
  mocks.dispatchLineProxyLocally.mockResolvedValue(new Response(null, { status: 200 }));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('submit with showIf', () => {
  test('a required field whose condition is not met may be empty (201)', async () => {
    const { bindings } = env();
    const res = await submit(bindings, {
      name: '山田太郎',
      topic: 'AI活用',
      ai_tools: 'ChatGPT',
      language: '',
    });

    expect(res.status).toBe(201);
    expect(savedSubmission()).toEqual({ name: '山田太郎', topic: 'AI活用', ai_tools: 'ChatGPT' });
  });

  test('a required field whose condition is met must still be answered (400)', async () => {
    const { bindings } = env();
    const res = await submit(bindings, { name: '山田太郎', topic: 'AI活用', ai_tools: '' });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('使っているAIツール は必須項目です');
    expect(mocks.createFormSubmission).not.toHaveBeenCalled();
  });

  test('answers to hidden fields are dropped before saving, metadata merge and the reply', async () => {
    const { bindings, bind } = env();
    const res = await submit(bindings, {
      name: '山田太郎',
      topic: 'AI活用',
      ai_tools: 'Claude',
      language: 'JavaScript', // a valid option, but hidden: topic is not プログラミング
    });

    expect(res.status).toBe(201);
    const saved = savedSubmission();
    expect(saved).not.toHaveProperty('language');
    expect(saved).toEqual({ name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' });

    // save_to_metadata merge must not receive the hidden answer either.
    expect(metadataWrites(bind)).toEqual([{
      existing: true,
      name: '山田太郎',
      topic: 'AI活用',
      ai_tools: 'Claude',
    }]);

    // The answer-summary reply (built from submissionData) went out and does
    // not show the hidden answer.
    const pushBody = await replyPushBody();
    expect(JSON.parse(pushBody)).toMatchObject({ to: 'U-real' });
    expect(pushBody).toContain('Claude');
    expect(pushBody).toContain('使っているAIツール');
    expect(pushBody).not.toContain('JavaScript');
    expect(pushBody).not.toContain('学びたい言語');
  });

  test('a radio answer that is not one of the options is rejected (400), so it cannot hide every branch', async () => {
    const { bindings } = env();
    for (const topic of ['その他', '  AI活用 ']) {
      const res = await submit(bindings, { name: '山田太郎', topic });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error)
        .toBe(`Invalid answer: topic: ${JSON.stringify(topic)} is not one of the options`);
    }
    expect(mocks.createFormSubmission).not.toHaveBeenCalled();
  });

  test('select and checkbox answers outside the options are rejected (400), hidden ones included', async () => {
    const { bindings } = env();
    const res = await submit(bindings, { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude', language: 'Rust' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/language: "Rust" is not one of the options/);

    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        { name: 'tools', label: 'ツール', type: 'checkbox', options: ['A', 'B'], showIf: { field: 'topic', in: ['AI活用'] } },
      ]),
    });
    const cb = await submit(bindings, { topic: 'AI活用', tools: ['A', 'Z'] });
    expect(cb.status).toBe(400);
    expect(((await cb.json()) as { error: string }).error).toMatch(/tools: "Z" is not one of the options/);
  });

  test('a stored option or showIf.in with CR fails the definition check: showIf off, 9c089f1 behaviour', async () => {
    const fields = [
      { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI\r活用', 'その他'] },
      { name: 'ai_tools', label: 'AIツール', type: 'text', required: true, showIf: { field: 'topic', in: ['AI\r活用'] } },
    ];
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(fields) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bindings } = env();
    expect(await currentFormVersion(bindings)).toMatch(/^v2:0:/);

    // ai_tools is required whatever the topic, and nothing is dropped.
    const missing = await submit(bindings, { topic: 'その他' }, null);
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('AIツール は必須項目です');
    const ok = await submit(bindings, { topic: 'その他', ai_tools: 'x' }, null);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual({ topic: 'その他', ai_tools: 'x' });
    warn.mockRestore();
  });

  test('on a showIf form, a shown required checkbox with [] is unanswered (400); hidden ones are not required', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        {
          name: 'tools',
          label: 'ツール',
          type: 'checkbox',
          required: true,
          options: ['A', 'B'],
          showIf: { field: 'topic', in: ['AI活用'] },
        },
      ]),
    });
    const { bindings } = env();

    const shownEmpty = await submit(bindings, { topic: 'AI活用', tools: [] });
    expect(shownEmpty.status).toBe(400);
    expect(((await shownEmpty.json()) as { error: string }).error).toBe('ツール は必須項目です');

    const hidden = await submit(bindings, { topic: 'プログラミング', tools: [] });
    expect(hidden.status).toBe(201);
    expect(savedSubmission()).toEqual({ topic: 'プログラミング' });
  });

  test.each([
    ['an array for a radio', { name: '山田太郎', topic: ['AI活用'], ai_tools: 'Claude' }, /topic: expected a string/],
    ['a number for a text', { name: 5, topic: 'AI活用', ai_tools: 'Claude' }, /name: expected a string/],
    ['null for a hidden field', { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude', language: null }, /language: expected a string/],
  ])('rejects %s (answers must match their field type) with 400', async (_label, data, message) => {
    const { bindings } = env();
    const res = await submit(bindings, data as Record<string, unknown>);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(mocks.createFormSubmission).not.toHaveBeenCalled();
  });

  test('a string for a checkbox is rejected with 400', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        { name: 'tools', label: 'ツール', type: 'checkbox', options: ['A'], showIf: { field: 'topic', in: ['AI活用'] } },
      ]),
    });
    const { bindings } = env();
    const res = await submit(bindings, { topic: 'AI活用', tools: 'A' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/tools: expected an array of strings/);
  });

  test('a shown required text answered with only spaces is unanswered (400)', async () => {
    const { bindings } = env();
    const res = await submit(bindings, { name: '   ', topic: 'AI活用', ai_tools: 'Claude' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('お名前 は必須項目です');
  });

  test('extra keys that are not fields are kept, as before', async () => {
    const { bindings } = env();
    const res = await submit(bindings, { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude', extra: 1 });
    expect(res.status).toBe(201);
    expect(savedSubmission()).toEqual({ name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude', extra: 1 });
  });

  test('without a webhook, x_username is an ordinary field that follows showIf', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        {
          name: 'x_username',
          label: 'X ID',
          type: 'text',
          required: true,
          showIf: { field: 'topic', in: ['プログラミング'] },
        },
      ]),
    });
    const { bindings, bind } = env();

    // Hidden (topic=AI活用): not required, and a value sent anyway is dropped.
    const res = await submit(bindings, { topic: 'AI活用', x_username: 'alice' });
    expect(res.status).toBe(201);
    expect(savedSubmission()).toEqual({ topic: 'AI活用' });
    expect(metadataWrites(bind)).toEqual([{ existing: true, topic: 'AI活用' }]);

    // Shown (topic=プログラミング): required.
    const missing = await submit(bindings, { topic: 'プログラミング' });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('X ID は必須項目です');
  });

  test('an existing form with both showIf and a webhook ignores showIf entirely (behaves as before)', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      on_submit_webhook_url: 'https://hook.example.test/check?language={language}',
    });
    const webhookFetch = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => new Response(JSON.stringify({ eligible: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', webhookFetch);
    const { bindings } = env();

    // Every required field is required, including the "hidden" branch.
    const missing = await submit(bindings, { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('学びたい言語 は必須項目です');

    // Nothing is dropped; the webhook URL template sees every answer.
    const data = { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude', language: 'Python' };
    const ok = await submit(bindings, data);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual(data);
    const webhookCall = webhookFetch.mock.calls.find(([url]) => String(url).startsWith('https://hook.example.test/'));
    expect(String(webhookCall![0])).toBe('https://hook.example.test/check?language=Python');
  });

  test('the condition is evaluated on the submitted answers, including chains', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        {
          name: 'level',
          label: 'レベル',
          type: 'radio',
          required: true,
          options: ['初級', '上級'],
          showIf: { field: 'topic', in: ['プログラミング'] },
        },
        {
          name: 'advanced',
          label: '上級の内容',
          type: 'checkbox',
          required: true,
          options: ['X', 'Y'],
          showIf: { field: 'level', in: ['上級'] },
        },
      ]),
    });
    const { bindings } = env();

    // level is hidden (topic=AI活用) → advanced is hidden too, though level=上級 was sent.
    const res = await submit(bindings, { topic: 'AI活用', level: '上級', advanced: ['X'] });
    expect(res.status).toBe(201);
    expect(savedSubmission()).toEqual({ topic: 'AI活用' });
  });

  test('forms without showIf behave as before', async () => {
    const plainFields = [
      { name: 'name', label: 'お名前', type: 'text', required: true },
      { name: 'memo', label: 'メモ', type: 'text' },
      { name: 'tags', label: 'タグ', type: 'checkbox', required: true, options: ['A'] },
    ];
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(plainFields) });
    const { bindings } = env();

    const missing = await submit(bindings, { name: '', tags: ['A'] });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('お名前 は必須項目です');

    // Extra keys not defined as fields are kept, and a required checkbox sent
    // as [] still passes on forms without showIf (unchanged rule).
    const data = { name: '山田太郎', memo: '', tags: [], extra: 'kept' };
    const ok = await submit(bindings, data);
    expect(ok.status).toBe(201);
    expect(mocks.createFormSubmission).toHaveBeenCalledWith(bindings.DB, {
      formId: 'form-1',
      friendId: 'friend-real',
      data: JSON.stringify(data),
    });
  });
});

describe('partial save (two-page X-Link forms only)', () => {
  const XLINK_WEBHOOK = 'https://verify.example.test/api/engagement-gates/gate-1/verify?username={x_username}';
  const twoPageFields = [
    { name: 'q1', label: 'Q1', type: 'radio', options: ['A', 'B'] },
    { name: 'q2', label: 'Q2', type: 'checkbox', options: ['X', 'Y'] },
    { name: 'q3', label: 'Q3', type: 'text' },
    { name: 'x_username', label: 'X ID', type: 'text' },
  ];

  test('the two-page X-Link page 1 keys (survey fields) are all merged, as before', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify(twoPageFields),
      on_submit_webhook_url: XLINK_WEBHOOK,
    });
    const { bindings, bind } = env();
    // What the LIFF two-page layout sends: every field except x_username.
    const surveyData = { q1: 'A', q2: ['X', 'Y'], q3: 'メモ' };
    const res = await partial(bindings, surveyData);
    expect(res.status).toBe(200);
    expect(metadataWrites(bind)).toEqual([{ existing: true, ...surveyData }]);
  });

  test('a stored numeric name is matched the way the page sends it (String(name))', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 123, label: '数値名', type: 'text' },
        { name: 'q1', label: 'Q1', type: 'radio', options: ['A', 'B'] },
        { name: 'x_username', label: 'X ID', type: 'text' },
      ]),
      on_submit_webhook_url: XLINK_WEBHOOK,
    });
    const { bindings, bind } = env();
    // The page builds surveyData[field.name] → {"123": "memo"}.
    const res = await partial(bindings, { 123: 'memo', q1: 'A', other: 'dropped' });
    expect(res.status).toBe(200);
    expect(metadataWrites(bind)).toEqual([{ existing: true, 123: 'memo', q1: 'A' }]);
  });

  test('on a two-page form, keys that are not its fields are dropped', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify(twoPageFields),
      on_submit_webhook_url: XLINK_WEBHOOK,
    });
    const { bindings, bind } = env();
    await partial(bindings, { q1: 'B', language: 'Python', 目標: 'other form key' });
    expect(metadataWrites(bind)).toEqual([{ existing: true, q1: 'B' }]);
  });

  test.each([
    ['a showIf form (one page, no webhook)', { ...baseForm }],
    ['a plain one-page form without x_username or webhook', {
      ...baseForm,
      fields: JSON.stringify([{ name: 'name', label: 'お名前', type: 'text' }]),
    }],
    ['a form with x_username but no webhook', {
      ...baseForm,
      fields: JSON.stringify(twoPageFields),
    }],
    ['a form with a webhook but no x_username', {
      ...baseForm,
      fields: JSON.stringify([{ name: 'name', label: 'お名前', type: 'text' }]),
      on_submit_webhook_url: 'https://hook.example.test/check',
    }],
  ])('refuses %s with 400 and writes nothing', async (_label, form) => {
    mocks.getFormById.mockResolvedValue(form);
    const { bindings, bind } = env();
    const res = await partial(bindings, { name: '山田太郎', topic: 'AI活用', language: 'Python' });
    expect(res.status).toBe(400);
    // The dedicated code lets the two-page page tell this refusal from
    // other failures.
    expect(await res.json()).toEqual({
      success: false,
      error: 'Partial save is only available for two-page X-Link forms',
      code: 'PARTIAL_NOT_AVAILABLE',
    });
    expect(bind).not.toHaveBeenCalled();
  });

  test('other /partial errors keep their old shape (no code)', async () => {
    mocks.getFormById.mockResolvedValue(null);
    const { bindings } = env();
    const missing = await partial(bindings, { language: 'Python' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ success: false, error: 'Form not found' });

    mocks.verifyCallerLineUserId.mockResolvedValue(null);
    const unauthorized = await partial(bindings, { language: 'Python' });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ success: false, error: 'Unauthorized' });
  });

  test('an unknown form id is 404 and writes nothing', async () => {
    mocks.getFormById.mockResolvedValue(null);
    const { bindings, bind } = env();
    const res = await partial(bindings, { language: 'Python' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe('Form not found');
    expect(metadataWrites(bind)).toEqual([]);
    expect(bind).not.toHaveBeenCalled();
  });
});


describe('save-time validation of showIf (POST / PUT /api/forms)', () => {
  const invalidCases: Array<[string, unknown[], RegExp]> = [
    [
      'duplicate names',
      [
        { name: 'topic', label: 't', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
        { name: 'note', label: 'a', type: 'text', showIf: { field: 'topic', in: ['A'] } },
        { name: 'note', label: 'b', type: 'text', showIf: { field: 'topic', in: ['B'] } },
      ],
      /duplicate field name "note"/,
    ],
    [
      'malformed showIf',
      [
        { name: 'topic', label: 't', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
        { name: 'x', label: 'x', type: 'text', showIf: { field: 'topic', in: 'A' } },
      ],
      /invalid showIf on "x"/,
    ],
    [
      'unknown target',
      [{ name: 'x', label: 'x', type: 'text', showIf: { field: 'nope', in: ['A'] } }],
      /unknown field "nope"/,
    ],
    [
      'self reference',
      [{ name: 'x', label: 'x', type: 'text', showIf: { field: 'x', in: ['A'] } }],
      /refers to itself/,
    ],
    [
      'cycle',
      [
        { name: 'a', label: 'a', type: 'text', showIf: { field: 'b', in: ['A'] } },
        { name: 'b', label: 'b', type: 'text', showIf: { field: 'a', in: ['A'] } },
      ],
      /form a cycle/,
    ],
    [
      'a control character in a name',
      [
        { name: 'topic', label: 't', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
        { name: 'a\rb', label: 'x', type: 'text', showIf: { field: 'topic', in: ['A'] } },
      ],
      /contains a control character/,
    ],
    [
      'a conditional required field named _skipWebhook',
      [
        { name: 'topic', label: 't', type: 'radio', options: ['A', 'B'] },
        { name: '_skipWebhook', label: 's', type: 'text', required: true, showIf: { field: 'topic', in: ['A'] } },
      ],
      /field name "_skipWebhook" is reserved/,
    ],
    [
      'a field named _webhookVerified',
      [
        { name: 'topic', label: 't', type: 'radio', options: ['A', 'B'] },
        { name: '_webhookVerified', label: 'v', type: 'text', showIf: { field: 'topic', in: ['A'] } },
      ],
      /field name "_webhookVerified" is reserved/,
    ],
    [
      'a conditional required field of type "hidden"',
      [
        { name: 'topic', label: 't', type: 'radio', options: ['A', 'B'] },
        { name: 'secret', label: '隠し', type: 'hidden', required: true, showIf: { field: 'topic', in: ['A'] } },
      ],
      /"secret" has an unsupported type/,
    ],
    [
      'a reserved name (__proto__)',
      [
        { name: '__proto__', label: 'p', type: 'text' },
        { name: 'x', label: 'x', type: 'text', showIf: { field: '__proto__', in: ['A'] } },
      ],
      /"__proto__" is reserved/,
    ],
  ];

  test.each(invalidCases)('POST rejects %s with 400', async (_label, fields, message) => {
    const { bindings } = env();
    const res = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'f', fields }),
    }, bindings);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(mocks.createForm).not.toHaveBeenCalled();
  });

  test.each(invalidCases)('PUT rejects %s with 400', async (_label, fields, message) => {
    const { bindings } = env();
    const res = await app(true).request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    }, bindings);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(message);
    expect(mocks.updateForm).not.toHaveBeenCalled();
  });

  test('fields without any showIf are not checked (duplicates still accepted as before)', async () => {
    mocks.createForm.mockImplementation(async (_db, input: { fields: string }) => ({ ...baseForm, fields: input.fields }));
    const fields = [
      { name: 'a', label: 'a', type: 'text' },
      { name: 'a', label: 'a2', type: 'text' },
    ];
    const { bindings } = env();

    const created = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'f', fields }),
    }, bindings);
    expect(created.status).toBe(201);

    const updated = await app(true).request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    }, bindings);
    expect(updated.status).toBe(200);

    // PUT without fields is not affected either.
    const renamed = await app(true).request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'renamed' }),
    }, bindings);
    expect(renamed.status).toBe(200);
  });

  function put(bindings: Env['Bindings'], body: Record<string, unknown>) {
    return app(true).request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, bindings);
  }

  test('POST rejects showIf together with a submit webhook', async () => {
    const { bindings } = env();
    const res = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'f',
        fields: consultationFields,
        onSubmitWebhookUrl: 'https://hook.example.test/check',
      }),
    }, bindings);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/cannot be used on a form with a submit webhook/);
    expect(mocks.createForm).not.toHaveBeenCalled();
  });

  test('PUT judges the state after the update: values not sent keep their current value', async () => {
    const { bindings } = env();

    // 1. Current form has showIf and no webhook → adding a webhook alone is refused.
    const addWebhook = await put(bindings, { onSubmitWebhookUrl: 'https://hook.example.test/check' });
    expect(addWebhook.status).toBe(400);
    expect(((await addWebhook.json()) as { error: string }).error).toMatch(/submit webhook/);

    // 2. Current form has a webhook and plain fields → adding showIf fields alone is refused.
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([{ name: 'name', label: 'お名前', type: 'text' }]),
      on_submit_webhook_url: 'https://hook.example.test/check',
    });
    const addShowIf = await put(bindings, { fields: consultationFields });
    expect(addShowIf.status).toBe(400);

    // 3. Sending showIf fields while clearing the webhook in the same update is fine.
    const both = await put(bindings, { fields: consultationFields, onSubmitWebhookUrl: null });
    expect(both.status).toBe(200);

    // 4. Removing the webhook from a form that has it is fine.
    const clear = await put(bindings, { onSubmitWebhookUrl: null });
    expect(clear.status).toBe(200);
    expect(mocks.updateForm).toHaveBeenCalledTimes(2);
  });

  test('PUT that changes neither fields nor the webhook is not checked (an existing unsupported form can still be renamed)', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      on_submit_webhook_url: 'https://hook.example.test/check',
    });
    const { bindings } = env();
    const res = await put(bindings, { name: 'renamed' });
    expect(res.status).toBe(200);
  });
});

describe('run-time decision: showIfEnabled (server is the source of truth)', () => {
  async function publicFlag(bindings: Env['Bindings']) {
    const res = await app().request('/api/forms/form-1', {}, bindings);
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: Record<string, unknown> }).data;
  }

  test('the public GET says true for a showIf form without webhook or webinar CTA', async () => {
    const { bindings } = env();
    expect((await publicFlag(bindings)).showIfEnabled).toBe(true);
    expect(mocks.isFormUsedByWebinar).toHaveBeenCalledWith(bindings.DB, 'form-1');
  });

  test('the public GET says false when a webinar CTA uses the form, or it has a webhook, or no showIf', async () => {
    const { bindings } = env();
    mocks.isFormUsedByWebinar.mockResolvedValue(true);
    expect((await publicFlag(bindings)).showIfEnabled).toBe(false);

    mocks.isFormUsedByWebinar.mockResolvedValue(false);
    mocks.getFormById.mockResolvedValue({ ...baseForm, on_submit_webhook_url: 'https://hook.example.test/check' });
    expect((await publicFlag(bindings)).showIfEnabled).toBe(false);

    mocks.isFormUsedByWebinar.mockClear();
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([{ name: 'name', label: 'お名前', type: 'text' }]),
    });
    expect((await publicFlag(bindings)).showIfEnabled).toBe(false);
    // No showIf → no extra lookup.
    expect(mocks.isFormUsedByWebinar).not.toHaveBeenCalled();
  });

  test('the admin GET is unchanged (no flag)', async () => {
    const { bindings } = env();
    const res = await app(true).request('/api/forms/form-1', {}, bindings);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty('showIfEnabled');
  });

  test('once a webinar CTA links the form, submit falls back to the pre-showIf behaviour', async () => {
    const { bindings } = env();
    // While showIf takes effect, the programming branch is hidden and not required.
    const before = await submit(bindings, { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' });
    expect(before.status).toBe(201);

    // A CTA gets linked (e.g. concurrently with the showIf edit) → showIf off:
    // every required field is required again and nothing is dropped.
    mocks.isFormUsedByWebinar.mockResolvedValue(true);
    const after = await submit(bindings, { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' });
    expect(after.status).toBe(400);
    expect(((await after.json()) as { error: string }).error).toBe('学びたい言語 は必須項目です');

    mocks.createFormSubmission.mockClear();
    const all = { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude', language: 'Python', extra: ['kept'] };
    const ok = await submit(bindings, all);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual(all);
  });
});

describe('formVersion: answers must come from the definition the screen showed', () => {
  const CHANGED = 'フォームが更新されました。開き直してください';
  const answers = { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' };

  /** v2:<1|0>:<first 16 hex of SHA-256 over the canonical fields JSON>. */
  async function expectedMark(fields: unknown[], on: boolean): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(fields)));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return `v2:${on ? 1 : 0}:${hex.slice(0, 16)}`;
  }

  test('the public GET returns a hash of the fields and the showIf bit', async () => {
    const { bindings } = env();
    const mark = await currentFormVersion(bindings);
    expect(mark).toMatch(/^v2:1:[0-9a-f]{16}$/);
    expect(mark).toBe(await expectedMark(consultationFields, true));

    const plain = [{ name: 'name', label: 'お名前', type: 'text' }];
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(plain) });
    expect(await currentFormVersion(bindings)).toBe(await expectedMark(plain, false));
  });

  test('the mark ignores updated_at / submit_count and key order, but follows the fields', async () => {
    const { bindings } = env();
    const original = await currentFormVersion(bindings);

    // Saving answers bumps submit_count and updated_at: same mark.
    mocks.getFormById.mockResolvedValue({ ...baseForm, submit_count: 99, updated_at: '2026-12-31T23:59:59.999+09:00' });
    expect(await currentFormVersion(bindings)).toBe(original);

    // Same definition with keys in another order: same mark.
    const reordered = consultationFields.map((f) =>
      Object.fromEntries(Object.entries(f).reverse()),
    );
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(reordered) });
    expect(await currentFormVersion(bindings)).toBe(original);

    // Any change to the fields (here: one option) changes it.
    const edited = consultationFields.map((f) =>
      f.name === 'language' ? { ...f, options: ['Python', 'Go'] } : f,
    );
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(edited) });
    expect(await currentFormVersion(bindings)).not.toBe(original);
  });

  test('the current mark is accepted', async () => {
    const { bindings } = env();
    const res = await submit(bindings, answers, await expectedMark(consultationFields, true));
    expect(res.status).toBe(201);
  });

  test.each([
    ['a mark from an older definition', 'v2:1:0000000000000000'],
    ['a mark from when showIf was off', 'v2:0:0000000000000000'],
    ['an old-format mark', `v1:1:${baseForm.updated_at}`],
    ['no mark (e.g. the webinar player or an older LIFF screen)', null],
    ['a mark that is not a string', 123 as unknown as string],
  ])('on a showIf form, %s → 409 and nothing is saved', async (_label, mark) => {
    const { bindings, bind } = env();
    const res = await submit(bindings, answers, mark);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: CHANGED });
    expect(mocks.createFormSubmission).not.toHaveBeenCalled();
    expect(metadataWrites(bind)).toEqual([]);
    expect(mocks.dispatchLineProxyLocally).not.toHaveBeenCalled();
  });

  test('a screen built while showIf was on gets 409 after showIf turned off (CTA linked)', async () => {
    const { bindings } = env();
    const mark = await currentFormVersion(bindings); // v2:1:…
    mocks.isFormUsedByWebinar.mockResolvedValue(true); // now off
    const res = await submit(bindings, answers, mark);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(CHANGED);
    expect(mocks.createFormSubmission).not.toHaveBeenCalled();
  });

  test('forms without showIf never look at the mark (as in 9c089f1)', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([{ name: 'name', label: 'お名前', type: 'text', required: true }]),
    });
    const { bindings } = env();
    expect((await submit(bindings, { name: '山田太郎' }, null)).status).toBe(201);
    expect((await submit(bindings, { name: '山田太郎' }, 'v2:0:stale')).status).toBe(201);
    expect((await submit(bindings, { name: '山田太郎' }, 'garbage')).status).toBe(201);
  });

  test('if only the webinar-CTA lookup fails, the public GET is 500 (never a 200 with showIfEnabled: false)', async () => {
    const { bindings, first } = env();
    mocks.isFormUsedByWebinar.mockRejectedValue(new Error('D1 unavailable'));
    const res = await app().request('/api/forms/form-1', {}, bindings);
    // The consultation slug lookup (env().first) ran and succeeded first.
    expect(first).toHaveBeenCalled();
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ success: false, error: 'Internal server error' });
    expect(JSON.stringify(body)).not.toContain('showIfEnabled');
  });

  test('if the webinar-CTA lookup fails, submit is 500 and nothing is saved', async () => {
    const { bindings, bind } = env();
    mocks.isFormUsedByWebinar.mockRejectedValue(new Error('D1 unavailable'));
    const res = await submit(bindings, answers, await expectedMark(consultationFields, true));
    expect(res.status).toBe(500);
    expect(mocks.createFormSubmission).not.toHaveBeenCalled();
    expect(metadataWrites(bind)).toEqual([]);
    expect(mocks.dispatchLineProxyLocally).not.toHaveBeenCalled();
  });
});

describe('duplicate field names turn showIf off at run time (definitions saved elsewhere)', () => {
  const dupFields = [
    { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
    { name: 'detail', label: 'AIの詳細', type: 'text', required: true, showIf: { field: 'topic', in: ['AI活用'] } },
    { name: 'detail', label: 'プログラミングの詳細', type: 'text', required: true, showIf: { field: 'topic', in: ['プログラミング'] } },
  ];

  test('the public GET says showIfEnabled: false, submit behaves as 9c089f1, and one warning line is logged', async () => {
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(dupFields) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bindings } = env();

    const res = await app().request('/api/forms/form-1', {}, bindings);
    const data = ((await res.json()) as { data: { showIfEnabled: boolean; formVersion: string } }).data;
    expect(data.showIfEnabled).toBe(false);
    expect(data.formVersion).toMatch(/^v2:0:/);
    // No CTA lookup needed once the definition is known to be ambiguous.
    expect(mocks.isFormUsedByWebinar).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      '[forms] showIf disabled for form form-1: fields: duplicate field name "detail" (names must be unique when showIf is used); fix the form definition',
    );

    // Submit (no mark, like the webinar player or a 9c089f1 screen): every
    // required field is required and nothing is dropped.
    const all = { topic: 'AI活用', detail: '共通の答え', extra: 'kept' };
    const ok = await submit(bindings, all, null);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual(all);
    // The warning only carries the form id and field names, never answers.
    expect(warn.mock.calls.flat().join(' ')).not.toContain('共通の答え');
    warn.mockRestore();
  });
});

describe('stored definitions that fail the save-time check keep showIf off (DA round 7)', () => {
  const cases: Array<[string, unknown[], Record<string, unknown>, Record<string, unknown>, string, RegExp]> = [
    [
      'a nameless field next to name "undefined"',
      [
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        { label: '名前なし', type: 'text' },
        { name: 'undefined', label: '詳細', type: 'text', required: true, showIf: { field: 'topic', in: ['プログラミング'] } },
      ],
      { topic: 'AI活用' },
      { topic: 'AI活用', undefined: 'kept' },
      '詳細 は必須項目です',
      /field #2 has no name/,
    ],
    [
      'x_username as a radio',
      [
        { name: 'x_username', label: 'X ID', type: 'radio', required: true, options: ['alice', 'bob'] },
        { name: 'note', label: 'メモ', type: 'text', required: true, showIf: { field: 'x_username', in: ['alice'] } },
      ],
      { x_username: 'bob' },
      { x_username: 'bob', note: 'kept' },
      'メモ は必須項目です',
      /"x_username" must be of type "text"/,
    ],
    [
      'a conditional required field of type "hidden"',
      [
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        { name: 'secret', label: '隠し項目', type: 'hidden', required: true, showIf: { field: 'topic', in: ['AI活用'] } },
        { name: 'note', label: 'メモ', type: 'text', required: true, showIf: { field: 'topic', in: ['プログラミング'] } },
      ],
      { topic: 'AI活用', secret: 'x' },
      { topic: 'AI活用', secret: 'x', note: 'kept' },
      'メモ は必須項目です',
      /"secret" has an unsupported type/,
    ],
    [
      'a required checkbox with options: [] in a branch',
      [
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        { name: 'tools', label: 'ツール', type: 'checkbox', required: true, options: [], showIf: { field: 'topic', in: ['AI活用'] } },
        { name: 'note', label: 'メモ', type: 'text', required: true, showIf: { field: 'topic', in: ['プログラミング'] } },
      ],
      { topic: 'AI活用', tools: [] },
      { topic: 'AI活用', tools: [], note: 'kept' },
      'メモ は必須項目です',
      /"tools" needs at least one option/,
    ],
    [
      'a blank option',
      [
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', ' '] },
        { name: 'ai_tools', label: 'AIツール', type: 'text', required: true, showIf: { field: 'topic', in: ['AI活用'] } },
      ],
      { topic: ' ' },
      { topic: ' ', ai_tools: 'kept' },
      'AIツール は必須項目です',
      /"topic" needs at least one option, all non-blank strings/,
    ],
  ];

  test.each(cases)('%s: GET says off with one warning; submit behaves as 9c089f1', async (
    _label, fields, partialAnswers, fullAnswers, requiredError, warning,
  ) => {
    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(fields) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { bindings } = env();

    const res = await app().request('/api/forms/form-1', {}, bindings);
    const data = ((await res.json()) as { data: { showIfEnabled: boolean; formVersion: string } }).data;
    expect(data.showIfEnabled).toBe(false);
    expect(data.formVersion).toMatch(/^v2:0:/);
    expect(mocks.isFormUsedByWebinar).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[forms\] showIf disabled for form form-1: /);
    expect(String(warn.mock.calls[0][0])).toMatch(warning);

    // Every required field is required (no branch hides anything)…
    const missing = await submit(bindings, partialAnswers, null);
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe(requiredError);
    // …and nothing is dropped, no mark needed (as in 9c089f1).
    const ok = await submit(bindings, fullAnswers, null);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual(fullAnswers);
    // The warnings never contain answers.
    expect(warn.mock.calls.flat().join(' ')).not.toContain('kept');
    warn.mockRestore();
  });

  test.each(cases)('%s: the save-time check refuses it (400)', async (_label, fields, _a, _b, _c, warning) => {
    const { bindings } = env();
    const res = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'f', fields }),
    }, bindings);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(warning);
  });
});

describe('webhook control keys as field names (DA round 10, M1)', () => {
  test.each(['_skipWebhook', '_webhookVerified'])(
    'a stored showIf definition with a field named %s keeps showIf off; submit is exactly 9c089f1',
    async (reserved) => {
      const fields = [
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
        { name: reserved, label: '詳細', type: 'text', required: true, showIf: { field: 'topic', in: ['AI活用'] } },
      ];
      mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(fields) });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { bindings } = env();

      const res = await app().request('/api/forms/form-1', {}, bindings);
      const data = ((await res.json()) as { data: { showIfEnabled: boolean } }).data;
      expect(data.showIfEnabled).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain(`field name "${reserved}" is reserved`);

      // 9c089f1: every required field is required, then the control key is
      // removed before saving (unchanged).
      const missing = await submit(bindings, { topic: 'プログラミング' }, null);
      expect(missing.status).toBe(400);
      expect(((await missing.json()) as { error: string }).error).toBe('詳細 は必須項目です');
      const ok = await submit(bindings, { topic: 'AI活用', [reserved]: 'x' }, null);
      expect(ok.status).toBe(201);
      expect(savedSubmission()).toEqual({ topic: 'AI活用' });
      warn.mockRestore();
    },
  );

  test('a form without showIf may still have a field named _skipWebhook (as before)', async () => {
    const plain = [
      { name: 'name', label: 'お名前', type: 'text', required: true },
      { name: '_skipWebhook', label: 's', type: 'text' },
    ];
    mocks.createForm.mockImplementation(async (_db, input: { fields: string }) => ({ ...baseForm, fields: input.fields }));
    const { bindings } = env();
    const created = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'f', fields: plain }),
    }, bindings);
    expect(created.status).toBe(201);

    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(plain) });
    const ok = await submit(bindings, { name: '山田太郎', _skipWebhook: 'x' }, null);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual({ name: '山田太郎' }); // removed as in 9c089f1
  });
});

describe('the type check only applies to forms that use showIf', () => {
  test('a form without showIf may still have type "hidden" (saved and submitted as before)', async () => {
    const plain = [
      { name: 'name', label: 'お名前', type: 'text', required: true },
      { name: 'campaign', label: 'キャンペーン', type: 'hidden' },
    ];
    mocks.createForm.mockImplementation(async (_db, input: { fields: string }) => ({ ...baseForm, fields: input.fields }));
    const { bindings } = env();
    const created = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'f', fields: plain }),
    }, bindings);
    expect(created.status).toBe(201);

    mocks.getFormById.mockResolvedValue({ ...baseForm, fields: JSON.stringify(plain) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await currentFormVersion(bindings)).toMatch(/^v2:0:/);
    expect(warn).not.toHaveBeenCalled(); // no showIf → nothing to warn about
    const data = { name: '山田太郎', campaign: 'spring' };
    const ok = await submit(bindings, data, null);
    expect(ok.status).toBe(201);
    expect(savedSubmission()).toEqual(data);
    warn.mockRestore();
  });
});

describe('showIf survives form create / update / read', () => {
  function rowFromInput(fields: string) {
    return { ...baseForm, fields };
  }

  test('POST /api/forms stores and returns showIf', async () => {
    mocks.createForm.mockImplementation(async (_db, input: { fields: string }) => rowFromInput(input.fields));
    const { bindings } = env();

    const res = await app(true).request('/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '個別相談フォーム', fields: consultationFields }),
    }, bindings);

    expect(res.status).toBe(201);
    const input = mocks.createForm.mock.calls[0][1] as { fields: string };
    expect(JSON.parse(input.fields)).toEqual(consultationFields);
    const body = (await res.json()) as { data: { fields: unknown[] } };
    expect(body.data.fields).toEqual(consultationFields);
  });

  test('PUT /api/forms/:id stores and returns showIf', async () => {
    const { bindings } = env();

    const res = await app(true).request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: consultationFields }),
    }, bindings);

    expect(res.status).toBe(200);
    const updates = mocks.updateForm.mock.calls[0][2] as { fields: string };
    expect(JSON.parse(updates.fields)).toEqual(consultationFields);
    const body = (await res.json()) as { data: { fields: unknown[] } };
    expect(body.data.fields).toEqual(consultationFields);
  });

  test('GET /api/forms/:id returns showIf to both the LIFF client and admins', async () => {
    const { bindings } = env();

    const publicRes = await app().request('/api/forms/form-1', {}, bindings);
    expect(publicRes.status).toBe(200);
    expect(((await publicRes.json()) as { data: { fields: unknown[] } }).data.fields)
      .toEqual(consultationFields);

    const adminRes = await app(true).request('/api/forms/form-1', {}, bindings);
    expect(adminRes.status).toBe(200);
    expect(((await adminRes.json()) as { data: { fields: unknown[] } }).data.fields)
      .toEqual(consultationFields);
  });
});
