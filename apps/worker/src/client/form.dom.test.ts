// @vitest-environment jsdom
/**
 * DOM tests for the LIFF form (client/form.ts) conditional display.
 * Drives the real initForm → render → events → submit path in jsdom with
 * `liff` and `fetch` stubbed.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { evaluateFormVisibility } from '../lib/form-visibility.js';
import { LEGACY_RENDER_FORMS } from './__fixtures__/legacy-render-forms.js';
import { LEGACY_RENDER_9C089F1 } from './__fixtures__/legacy-render-9c089f1.js';

interface FetchCall {
  url: string;
  body: unknown;
  /** The request body exactly as sent (JSON text). */
  raw: string | undefined;
}

const consultationFields = [
  { name: 'name', label: 'お名前', type: 'text', required: true },
  { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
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

/**
 * The public form GET. `showIfEnabled` is what the server decides (showIf
 * present, no webhook, no webinar CTA — there are no CTAs in these tests);
 * tests override it to play other server decisions.
 */
function formDef(fields: unknown[], extra: Record<string, unknown> = {}) {
  const hasShowIf = fields.some(
    (f) => f !== null && typeof f === 'object' && (f as { showIf?: unknown }).showIf != null,
  );
  return {
    showIfEnabled: hasShowIf && !extra.hasSubmitWebhook,
    id: 'form-1',
    name: '個別相談フォーム',
    description: null,
    fields,
    isActive: true,
    hideProfile: true,
    hasSubmitWebhook: false,
    webhookOrigin: null,
    webhookGateId: null,
    onSubmitMessageContent: null,
    onSubmitWebhookFailMessage: null,
    consultationWebinarSlug: null,
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function mountForm(
  def: ReturnType<typeof formDef>,
  submitResponse: () => Response = () => jsonResponse({ success: true, data: { id: 's-1' } }, 201),
) {
  document.body.innerHTML = '<div id="app"></div>';
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const raw = init?.body ? String(init.body) : undefined;
    calls.push({ url, body: raw ? JSON.parse(raw) : undefined, raw });
    if (url === '/api/forms/form-1') return jsonResponse({ success: true, data: def });
    // X Harness (two-page X-Link form): replier pool and verification.
    if (url.includes('/repliers')) return jsonResponse({ success: true, data: [] });
    if (url.includes('/verify?')) {
      return jsonResponse({ success: true, data: { eligible: true, conditions: [] } });
    }
    if (url.endsWith('/submit')) return submitResponse();
    return jsonResponse({ success: true });
  }));
  vi.stubGlobal('liff', {
    init: vi.fn(),
    isLoggedIn: () => true,
    login: vi.fn(),
    getProfile: async () => ({ userId: 'U-test', displayName: 'Test' }),
    getIDToken: () => 'id-token',
    isInClient: () => false,
    closeWindow: vi.fn(),
  });
  // form.ts keeps module-level state; load a fresh copy per test.
  vi.resetModules();
  const { initForm } = await import('./form.js');
  await initForm('form-1');
  return { calls };
}

/**
 * The `.form-field` wrapper of a field. With showIf it carries
 * data-field-name; without (9c089f1 markup) it is found through the input.
 */
function wrapper(name: string): HTMLElement {
  const found =
    Array.from(document.querySelectorAll<HTMLElement>('[data-field-name]'))
      .find((el) => el.dataset.fieldName === name) ??
    (document.getElementsByName(name)[0]?.closest('.form-field') as HTMLElement | null);
  if (!found) throw new Error(`no wrapper for ${name}`);
  return found;
}

function chooseRadio(name: string, value: string): void {
  const radio = Array.from(document.getElementsByName(name))
    .find((el) => (el as HTMLInputElement).value === value) as HTMLInputElement;
  radio.click(); // jsdom fires input + change like a real tap
}

function typeInto(name: string, value: string): void {
  const el = document.getElementsByName(name)[0] as HTMLInputElement | HTMLSelectElement;
  el.value = value;
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

function submitForm(id: string): void {
  document.getElementById(id)!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

function submitCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((c) => c.url === '/api/forms/form-1/submit');
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('LIFF form conditional display (single page)', () => {
  test('switching the theme hides and shows the dependent fields', async () => {
    await mountForm(formDef(consultationFields));

    expect(wrapper('name').hidden).toBe(false);
    expect(wrapper('topic').hidden).toBe(false);
    expect(wrapper('ai_tools').hidden).toBe(true);
    expect(wrapper('language').hidden).toBe(true);

    chooseRadio('topic', 'AI活用');
    expect(wrapper('ai_tools').hidden).toBe(false);
    expect(wrapper('language').hidden).toBe(true);

    chooseRadio('topic', 'プログラミング');
    expect(wrapper('ai_tools').hidden).toBe(true);
    expect(wrapper('language').hidden).toBe(false);
  });

  test('a hidden required field does not block submit, and its value is not sent', async () => {
    const { calls } = await mountForm(formDef(consultationFields));

    // Answer the programming branch first, then switch to AI.
    chooseRadio('topic', 'プログラミング');
    typeInto('language', 'Python');
    chooseRadio('topic', 'AI活用');
    typeInto('name', '山田太郎');
    typeInto('ai_tools', 'Claude');

    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));

    expect(submitCalls(calls)[0].body).toEqual({
      data: { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' },
    });
  });

  test('a shown required field still blocks submit', async () => {
    const { calls } = await mountForm(formDef(consultationFields));

    typeInto('name', '山田太郎');
    chooseRadio('topic', 'AI活用');
    submitForm('liff-form');
    await Promise.resolve();

    expect(submitCalls(calls)).toHaveLength(0);
    expect(document.querySelector('.form-error-msg')?.textContent).toBe('使っているAIツール は必須項目です');
  });

  test('a previously entered value is kept when the field is shown again', async () => {
    await mountForm(formDef(consultationFields));

    chooseRadio('topic', 'プログラミング');
    typeInto('language', 'JavaScript');
    chooseRadio('topic', 'AI活用');
    chooseRadio('topic', 'プログラミング');

    expect(wrapper('language').hidden).toBe(false);
    expect((document.getElementsByName('language')[0] as HTMLSelectElement).value).toBe('JavaScript');
  });

  test('a field name with quotes does not break the form', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'topic', label: 'テーマ', type: 'radio', options: ['A', 'B'] },
      { name: 'a"b', label: '引用符', type: 'text' },
      { name: 'only_b', label: 'B用', type: 'text', required: true, showIf: { field: 'topic', in: ['B'] } },
    ]));

    expect(wrapper('a"b').hidden).toBe(false);
    expect(wrapper('only_b').hidden).toBe(true);
    typeInto('a"b', 'quoted');
    chooseRadio('topic', 'A');

    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].body).toEqual({ data: { topic: 'A', 'a"b': 'quoted' } });
  });

  test('forms without showIf render and submit every field as before', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'name', label: 'お名前', type: 'text', required: true },
      { name: 'tags', label: 'タグ', type: 'checkbox', options: ['A', 'B'] },
      { name: 'memo', label: 'メモ', type: 'textarea' },
    ]));

    // 9c089f1 markup: plain .form-field wrappers, no data-field-name / hidden.
    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('.form-field'));
    expect(wrappers).toHaveLength(3);
    expect(wrappers.every((w) => w.attributes.length === 1 && w.className === 'form-field')).toBe(true);

    typeInto('name', '山田太郎');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].body).toEqual({ data: { name: '山田太郎', tags: [], memo: '' } });
  });
});

describe('LIFF form conditional display: scope', () => {
  test('without a webhook, x_username is an ordinary field that follows showIf', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
      { name: 'x_username', label: 'X ID', type: 'text', required: true, showIf: { field: 'topic', in: ['プログラミング'] } },
    ]));

    // One-page layout (no webhook): no survey page.
    expect(document.getElementById('survey-form')).toBeNull();
    expect(wrapper('x_username').hidden).toBe(true);
    chooseRadio('topic', 'プログラミング');
    expect(wrapper('x_username').hidden).toBe(false);
    typeInto('x_username', 'alice');
    chooseRadio('topic', 'AI活用');
    expect(wrapper('x_username').hidden).toBe(true);

    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].body).toEqual({ data: { topic: 'AI活用' } });
  });

  test('with a webhook, showIf is ignored: every field is shown and required as before', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
      { name: 'language', label: '学びたい言語', type: 'text', required: true, showIf: { field: 'topic', in: ['プログラミング'] } },
      { name: 'x_username', label: 'X ID', type: 'text', required: true, showIf: { field: 'topic', in: ['never'] } },
    ], { hasSubmitWebhook: true }));

    // Two-page X-Link layout, every wrapper shown.
    expect(document.getElementById('survey-form')).not.toBeNull();
    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('.form-field'));
    expect(wrappers).toHaveLength(3);
    expect(wrappers.every((w) => w.attributes.length === 1 && !w.hasAttribute('hidden'))).toBe(true);

    chooseRadio('topic', 'AI活用');
    expect(wrapper('language').hidden).toBe(false);

    // language is still required on page 1 (no showIf effect).
    submitForm('survey-form');
    await Promise.resolve();
    expect(document.querySelector('.form-error-msg')?.textContent).toBe('学びたい言語 は必須項目です');
    expect(calls.filter((c) => c.url === '/api/forms/form-1/partial')).toHaveLength(0);

    typeInto('language', 'Python');
    submitForm('survey-form');
    await vi.waitFor(() => expect(document.getElementById('form-page-2')!.hidden).toBe(false));
    const partial = calls.filter((c) => c.url === '/api/forms/form-1/partial');
    expect(partial).toHaveLength(1);
    expect(partial[0].body).toEqual({ data: { topic: 'AI活用', language: 'Python' } });
  });

  test('a field named __proto__ gives the same visibility on screen and in the submitted data', async () => {
    const fields = [
      { name: '__proto__', label: 'P', type: 'text' },
      { name: 'dep', label: '依存', type: 'text', required: true, showIf: { field: '__proto__', in: ['A'] } },
    ];
    const { calls } = await mountForm(formDef(fields));

    expect(wrapper('dep').hidden).toBe(true);
    typeInto('__proto__', 'A');
    expect(wrapper('dep').hidden).toBe(false);
    typeInto('dep', 'shown');

    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    const sent = (submitCalls(calls)[0].body as { data: Record<string, unknown> }).data;
    expect(Object.prototype.hasOwnProperty.call(sent, '__proto__')).toBe(true);
    expect(sent.__proto__).toBe('A');
    expect(sent.dep).toBe('shown');
    // The server evaluates the parsed payload the same way: dep stays visible.
    expect(evaluateFormVisibility(fields, sent).visible).toEqual([true, true]);
  });
});

describe('the screen follows only the server flag', () => {
  test('showIfEnabled: false (e.g. a webinar CTA links the form): every field is shown, required and sent', async () => {
    const { calls } = await mountForm(formDef(consultationFields, { showIfEnabled: false }));

    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('.form-field'));
    expect(wrappers).toHaveLength(4);
    expect(wrappers.every((w) => w.attributes.length === 1 && !w.hasAttribute('hidden'))).toBe(true);

    typeInto('name', '山田太郎');
    chooseRadio('topic', 'AI活用');
    typeInto('ai_tools', 'Claude');
    expect(wrapper('language').hidden).toBe(false);

    submitForm('liff-form');
    await Promise.resolve();
    expect(document.querySelector('.form-error-msg')?.textContent).toBe('学びたい言語 は必須項目です');
    expect(submitCalls(calls)).toHaveLength(0);

    typeInto('language', 'Python');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].raw)
      .toBe('{"data":{"name":"山田太郎","topic":"AI活用","ai_tools":"Claude","language":"Python"}}');
  });

  test('an older server without the flag: every field is shown', async () => {
    const def: Record<string, unknown> = formDef(consultationFields);
    delete def.showIfEnabled;
    await mountForm(def as ReturnType<typeof formDef>);
    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('.form-field'));
    expect(wrappers).toHaveLength(4);
    expect(wrappers.every((w) => w.attributes.length === 1 && !w.hasAttribute('hidden'))).toBe(true);
    chooseRadio('topic', 'AI活用');
    expect(wrapper('language').hidden).toBe(false);
  });

  test('an option written with CR still opens its branch (the browser reads it as LF)', async () => {
    await mountForm(formDef([
      { name: 'topic', label: 'テーマ', type: 'radio', options: ['AI\r活用', 'その他'] },
      { name: 'ai', label: 'AI', type: 'text', showIf: { field: 'topic', in: ['AI\r活用'] } },
    ]));
    expect(wrapper('ai').hidden).toBe(true);
    const radio = document.getElementsByName('topic')[0] as HTMLInputElement;
    expect(radio.value).toBe('AI\n活用'); // HTML turned the CR into LF
    radio.click();
    expect(wrapper('ai').hidden).toBe(false);
  });
});

describe('payloads are unchanged from before showIf when showIf is off (9c089f1)', () => {
  // Before showIf, the LIFF form built payloads on a plain `{}`. Assigning a
  // string to `__proto__` on a plain object is ignored, so a field literally
  // named `__proto__` was never sent. When showIf is off the payload must stay
  // byte-for-byte the same.

  test('one-page form without showIf: a __proto__ field is not sent, exactly as before', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'name', label: 'お名前', type: 'text', required: true },
      { name: '__proto__', label: 'P', type: 'text' },
      { name: 'tags', label: 'タグ', type: 'checkbox', options: ['A', 'B'] },
    ]));

    typeInto('name', '山田太郎');
    typeInto('__proto__', 'X');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));

    expect(submitCalls(calls)[0].raw).toBe('{"data":{"name":"山田太郎","tags":[]}}');
  });

  test('two-page X-Link form (webhook, showIf ignored): partial save and final submit send the same JSON as before', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'q1', label: 'Q1', type: 'radio', required: true, options: ['A', 'B'] },
      { name: '__proto__', label: 'P', type: 'text' },
      { name: 'note', label: 'メモ', type: 'text', showIf: { field: 'q1', in: ['B'] } },
      { name: 'x_username', label: 'X ID', type: 'text', required: true },
    ], {
      hasSubmitWebhook: true,
      webhookOrigin: 'https://xh.example.test',
      webhookGateId: 'gate-1',
    }));

    // Page 1 (survey). showIf is ignored on webhook forms: note stays shown.
    chooseRadio('q1', 'A');
    typeInto('__proto__', 'X');
    typeInto('note', ' memo ');
    expect(wrapper('note').hidden).toBe(false);
    submitForm('survey-form');
    await vi.waitFor(() => expect(document.getElementById('form-page-2')!.hidden).toBe(false));

    const partial = calls.filter((c) => c.url === '/api/forms/form-1/partial');
    expect(partial).toHaveLength(1);
    expect(partial[0].raw).toBe('{"data":{"q1":"A","note":"memo"}}');

    // Page 2: enter the X ID; leaving the field verifies it against X Harness.
    typeInto('x_username', 'alice');
    document.getElementsByName('x_username')[0].dispatchEvent(new Event('blur'));
    await vi.waitFor(() => expect(calls.some((c) => c.url.includes('/verify?username=alice'))).toBe(true));
    await new Promise((r) => setTimeout(r, 0));

    // Final submit (plays the condition animation, ~3.3 s).
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1), { timeout: 8000 });
    expect(submitCalls(calls)[0].raw).toBe('{"data":{"q1":"A","note":" memo ","x_username":"alice"}}');
  }, 15000);
});

describe('rendering is identical to 9c089f1 when showIf does not take effect', () => {
  const app = () => document.getElementById('app')!.innerHTML;

  test.each(Object.keys(LEGACY_RENDER_FORMS) as Array<keyof typeof LEGACY_RENDER_FORMS>)(
    '%s: same HTML as 9c089f1 (showIfEnabled: false)',
    async (key) => {
      await mountForm({ ...LEGACY_RENDER_FORMS[key], showIfEnabled: false } as unknown as ReturnType<typeof formDef>);
      expect(app()).toBe(LEGACY_RENDER_9C089F1[key]);
    },
  );

  test.each(Object.keys(LEGACY_RENDER_FORMS) as Array<keyof typeof LEGACY_RENDER_FORMS>)(
    '%s: same HTML as 9c089f1 (older server without the flag)',
    async (key) => {
      await mountForm({ ...LEGACY_RENDER_FORMS[key] } as unknown as ReturnType<typeof formDef>);
      expect(app()).toBe(LEGACY_RENDER_9C089F1[key]);
    },
  );

  test('a field without a name on a form where showIf takes effect: renders and stays shown', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'topic', label: 'テーマ', type: 'radio', options: ['A', 'B'] },
      { label: '備考', type: 'text' },
      { name: null, label: '番号', type: 'number' },
      { name: 'b_only', label: 'B用', type: 'text', showIf: { field: 'topic', in: ['B'] } },
    ]));

    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('.form-field'));
    expect(wrappers).toHaveLength(4);
    // Unnamed fields get no data-field-name, so they are never hidden.
    expect(wrappers.map((w) => w.dataset.fieldName ?? null)).toEqual(['topic', null, null, 'b_only']);
    expect(wrappers[1].hidden).toBe(false);
    expect(wrappers[3].hidden).toBe(true);
    chooseRadio('topic', 'B');
    expect(wrappers[1].hidden).toBe(false);
    expect(wrappers[3].hidden).toBe(false);

    typeInto('b_only', 'b');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
  });
});

describe('formVersion on the screen', () => {
  const CHANGED = 'フォームが更新されました。開き直してください';

  test('with showIf on, the screen sends back the formVersion it was built from', async () => {
    const { calls } = await mountForm(formDef(consultationFields, { formVersion: 'v1:1:2026-08-01T00:00:00+09:00' }));
    typeInto('name', '山田太郎');
    chooseRadio('topic', 'AI活用');
    typeInto('ai_tools', 'Claude');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].body).toEqual({
      data: { name: '山田太郎', topic: 'AI活用', ai_tools: 'Claude' },
      formVersion: 'v1:1:2026-08-01T00:00:00+09:00',
    });
  });

  test('with showIf off, no formVersion is sent (same request as 9c089f1)', async () => {
    const { calls } = await mountForm(formDef([
      { name: 'name', label: 'お名前', type: 'text', required: true },
    ], { formVersion: 'v1:0:2026-08-01T00:00:00+09:00' }));
    typeInto('name', '山田太郎');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].raw).toBe('{"data":{"name":"山田太郎"}}');
  });

  test('a 409 shows the server message as is and keeps the answers on screen', async () => {
    await mountForm(
      formDef(consultationFields, { formVersion: 'v1:1:old' }),
      () => jsonResponse({ success: false, error: CHANGED }, 409),
    );
    typeInto('name', '山田太郎');
    chooseRadio('topic', 'AI活用');
    typeInto('ai_tools', 'Claude');
    submitForm('liff-form');
    await vi.waitFor(() => expect(document.querySelector('.form-error-msg')?.textContent).toBe(CHANGED));
    expect((document.getElementsByName('ai_tools')[0] as HTMLInputElement).value).toBe('Claude');
    expect((document.getElementById('submitBtn') as HTMLButtonElement).disabled).toBe(false);
  });
});
