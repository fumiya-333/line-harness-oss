import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';

const mocks = vi.hoisted(() => ({
  getFormById: vi.fn(),
  createForm: vi.fn(),
  updateFormIfUnchanged: vi.fn(),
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
  updateFormIfUnchanged: mocks.updateFormIfUnchanged,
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

function submit(bindings: Env['Bindings'], data: Record<string, unknown>) {
  return app().request('/api/forms/form-1/submit', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer valid-line-id-token',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data }),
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
  // Default: the optimistic-lock update succeeds and applies the (camelCase)
  // updates the route passes; only `fields` / `name` matter in these tests.
  mocks.updateFormIfUnchanged.mockImplementation(
    async (_db: unknown, _id: string, updates: Record<string, unknown>, expected: Record<string, unknown>) => ({
      status: 'updated',
      form: { ...expected, ...('fields' in updates ? { fields: updates.fields } : {}), ...('name' in updates ? { name: updates.name } : {}) },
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
      language: 'Python-hidden', // hidden: topic is not プログラミング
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
    expect(pushBody).not.toContain('Python-hidden');
    expect(pushBody).not.toContain('学びたい言語');
  });

  test('surrounding whitespace in the branching answer does not change the result', async () => {
    const { bindings } = env();
    const res = await submit(bindings, { name: '山田太郎', topic: '  AI活用 ', ai_tools: '' });
    // ai_tools is shown (the trimmed topic matches) and required → 400.
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('使っているAIツール は必須項目です');
  });

  test('on a showIf form, a shown required checkbox with [] is unanswered (400); hidden ones are not required', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true },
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
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true },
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
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true },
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
        { name: 'topic', label: '相談テーマ', type: 'radio', required: true },
        {
          name: 'level',
          label: 'レベル',
          type: 'radio',
          required: true,
          showIf: { field: 'topic', in: ['プログラミング'] },
        },
        {
          name: 'advanced',
          label: '上級の内容',
          type: 'checkbox',
          required: true,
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
  test('a form where showIf is enabled refuses partial saves with 400 and writes nothing', async () => {
    const { bindings, bind } = env();
    const res = await partial(bindings, { name: '山田太郎', topic: 'AI活用', language: 'Python' });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/not supported for forms that use showIf/);
    expect(mocks.getFormById).toHaveBeenCalledWith(bindings.DB, 'form-1');
    expect(metadataWrites(bind)).toEqual([]);
  });

  test('a form with showIf and a webhook (showIf unsupported) merges the partial data as before', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      on_submit_webhook_url: 'https://hook.example.test/check',
    });
    const { bindings, bind } = env();
    const data = { name: '山田太郎', topic: 'AI活用', language: 'Python' };
    const res = await partial(bindings, data);
    expect(res.status).toBe(200);
    expect(metadataWrites(bind)).toEqual([{ existing: true, ...data }]);
  });

  test('forms without showIf merge only keys that are fields of that form', async () => {
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([{ name: 'name', label: 'お名前', type: 'text' }]),
    });
    const { bindings, bind } = env();
    const res = await partial(bindings, { name: '山田太郎', language: 'Python', anything: 'dropped' });
    expect(res.status).toBe(200);
    expect(metadataWrites(bind)).toEqual([{ existing: true, name: '山田太郎' }]);
  });

  test('the two-page X-Link page 1 keys (survey fields) are all merged, as before', async () => {
    // What the LIFF two-page layout sends to /partial: every survey field
    // (all fields except x_username), which are all fields of the form.
    mocks.getFormById.mockResolvedValue({
      ...baseForm,
      fields: JSON.stringify([
        { name: 'q1', label: 'Q1', type: 'radio', options: ['A', 'B'] },
        { name: 'q2', label: 'Q2', type: 'checkbox', options: ['X', 'Y'] },
        { name: 'q3', label: 'Q3', type: 'text' },
        { name: 'x_username', label: 'X ID', type: 'text' },
      ]),
      on_submit_webhook_url: 'https://verify.example.test/api/engagement-gates/gate-1/verify?username={x_username}',
    });
    const { bindings, bind } = env();
    const surveyData = { q1: 'A', q2: ['X', 'Y'], q3: 'メモ' };
    const res = await partial(bindings, surveyData);
    expect(res.status).toBe(200);
    expect(metadataWrites(bind)).toEqual([{ existing: true, ...surveyData }]);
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
        { name: 'topic', label: 't', type: 'radio' },
        { name: 'note', label: 'a', type: 'text', showIf: { field: 'topic', in: ['A'] } },
        { name: 'note', label: 'b', type: 'text', showIf: { field: 'topic', in: ['B'] } },
      ],
      /duplicate field name "note"/,
    ],
    [
      'malformed showIf',
      [
        { name: 'topic', label: 't', type: 'radio' },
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
        { name: 'topic', label: 't', type: 'radio' },
        { name: 'a\rb', label: 'x', type: 'text', showIf: { field: 'topic', in: ['A'] } },
      ],
      /contains a control character/,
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
    expect(mocks.updateFormIfUnchanged).not.toHaveBeenCalled();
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
    expect(mocks.updateFormIfUnchanged).toHaveBeenCalledTimes(2);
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
    const updates = mocks.updateFormIfUnchanged.mock.calls[0][2] as { fields: string };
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
