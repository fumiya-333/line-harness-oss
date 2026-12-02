// @vitest-environment jsdom
/**
 * DOM tests for the LIFF form (client/form.ts) conditional display.
 * Drives the real initForm → render → events → submit path in jsdom with
 * `liff` and `fetch` stubbed.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { conditionsEnabled, evaluateFormVisibility } from '../lib/form-visibility.js';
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
  return {
    // Exactly what the server would send (same conditionsEnabled; no webinar
    // CTAs in these tests).
    showIfEnabled: conditionsEnabled(fields, {
      hasSubmitWebhook: Boolean(extra.hasSubmitWebhook),
      usedByWebinar: false,
    }),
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
  partialResponse: () => Response = () => jsonResponse({ success: true }),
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
    if (url.endsWith('/partial')) return partialResponse();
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
 * Form controls with this name inside #app (like a person would use them):
 * never <meta name="..."> or other elements in the page head.
 */
function controlsNamed(name: string): Array<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement> {
  return Array.from(
    document.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      '#app input, #app select, #app textarea',
    ),
  ).filter((el) => el.name === name);
}

/**
 * The `.form-field` wrapper of a field. With showIf it carries
 * data-field-name; without (9c089f1 markup) it is found through the input.
 */
function wrapper(name: string): HTMLElement {
  const found =
    Array.from(document.querySelectorAll<HTMLElement>('[data-field-name]'))
      .find((el) => el.dataset.fieldName === name) ??
    (controlsNamed(name)[0]?.closest('.form-field') as HTMLElement | null);
  if (!found) throw new Error(`no wrapper for ${name}`);
  return found;
}

function chooseRadio(name: string, value: string): void {
  const radio = Array.from(controlsNamed(name))
    .find((el) => (el as HTMLInputElement).value === value) as HTMLInputElement;
  radio.click(); // jsdom fires input + change like a real tap
}

function typeInto(name: string, value: string): void {
  const el = controlsNamed(name)[0] as HTMLInputElement | HTMLSelectElement;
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

  test('with showIf on, the screen decides "unanswered" like the server (blank text blocks submit)', async () => {
    const { calls } = await mountForm(formDef(consultationFields));
    typeInto('name', '山田太郎');
    chooseRadio('topic', 'AI活用');
    typeInto('ai_tools', ' \n\t ');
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
    expect((controlsNamed('language')[0] as HTMLSelectElement).value).toBe('JavaScript');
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

  test('a field named __proto__ fails the definition check: showIf off, payload as in 9c089f1', async () => {
    const fields = [
      { name: '__proto__', label: 'P', type: 'text' },
      { name: 'dep', label: '依存', type: 'text', required: true, showIf: { field: '__proto__', in: ['A'] } },
    ];
    const def = formDef(fields);
    expect(def.showIfEnabled).toBe(false); // reserved name → the server keeps showIf off
    const { calls } = await mountForm(def);

    expect(wrapper('dep').hidden).toBe(false);
    typeInto('__proto__', 'A');
    typeInto('dep', 'shown');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    // Plain object as in 9c089f1: the string-valued __proto__ key is not sent.
    expect(submitCalls(calls)[0].raw).toBe('{"data":{"dep":"shown"}}');
    expect(evaluateFormVisibility(fields, { dep: 'shown' }).visible).toEqual([true, false]);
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

  test('an option written with CR fails the definition check: every field is shown (showIf off)', async () => {
    const def = formDef([
      { name: 'topic', label: 'テーマ', type: 'radio', options: ['AI\r活用', 'その他'] },
      { name: 'ai', label: 'AI', type: 'text', showIf: { field: 'topic', in: ['AI\r活用'] } },
    ]);
    expect(def.showIfEnabled).toBe(false);
    await mountForm(def);
    expect(wrapper('ai').hidden).toBe(false);
    (controlsNamed('topic')[1] as HTMLInputElement).click();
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
    controlsNamed('x_username')[0].dispatchEvent(new Event('blur'));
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

  test.each(['invalidNamelessAndUndefined', 'invalidXUsernameRadio', 'invalidBlankOption'] as const)(
    '%s: the server keeps showIf off, and the screen is the 9c089f1 HTML',
    async (key) => {
      const def = LEGACY_RENDER_FORMS[key];
      const showIfEnabled = conditionsEnabled(def.fields as unknown as unknown[], {
        hasSubmitWebhook: def.hasSubmitWebhook,
        usedByWebinar: false,
      });
      expect(showIfEnabled).toBe(false);
      await mountForm({ ...def, showIfEnabled } as unknown as ReturnType<typeof formDef>);
      expect(app()).toBe(LEGACY_RENDER_9C089F1[key]);
    },
  );

  test('a field without a name fails the definition check: showIf off, no wrapper attributes', async () => {
    const def = formDef([
      { name: 'topic', label: 'テーマ', type: 'radio', options: ['A', 'B'] },
      { label: '備考', type: 'text' },
      { name: 'b_only', label: 'B用', type: 'text', showIf: { field: 'topic', in: ['B'] } },
    ]);
    expect(def.showIfEnabled).toBe(false);
    await mountForm(def);
    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('.form-field'));
    expect(wrappers).toHaveLength(3);
    expect(wrappers.every((w) => w.attributes.length === 1 && w.className === 'form-field')).toBe(true);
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
    expect((controlsNamed('ai_tools')[0] as HTMLInputElement).value).toBe('Claude');
    expect((document.getElementById('submitBtn') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('the real page head (index.html) does not interfere with field lookup', () => {
  // apps/worker/index.html puts <meta name="viewport"> (and others) in <head>.
  const realHead = (() => {
    const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
    return html.slice(html.indexOf('<head>') + '<head>'.length, html.indexOf('</head>'));
  })();

  afterEach(() => {
    document.head.innerHTML = '';
  });

  test('a field named "viewport" opens its branch and is submitted (showIf on)', async () => {
    document.head.innerHTML = realHead;
    expect(document.querySelector('meta[name="viewport"]')).not.toBeNull();

    const def = formDef([
      { name: 'viewport', label: 'テーマ', type: 'text', required: true },
      { name: 'ai', label: 'AIの詳細', type: 'text', required: true, showIf: { field: 'viewport', in: ['AI活用'] } },
    ]);
    expect(def.showIfEnabled).toBe(true);
    const { calls } = await mountForm(def);

    expect(wrapper('ai').hidden).toBe(true);
    typeInto('viewport', 'AI活用');
    expect(wrapper('ai').hidden).toBe(false);

    // Required check reads the real input, not the meta element.
    typeInto('ai', 'Claude');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect((submitCalls(calls)[0].body as { data: unknown }).data).toEqual({ viewport: 'AI活用', ai: 'Claude' });
  });

  test('with showIf off the page behaves as 9c089f1 (lookup unchanged)', async () => {
    document.head.innerHTML = realHead;
    const def = formDef([{ name: 'memo', label: 'メモ', type: 'text', required: true }]);
    expect(def.showIfEnabled).toBe(false);
    const { calls } = await mountForm(def);
    typeInto('memo', 'x');
    submitForm('liff-form');
    await vi.waitFor(() => expect(submitCalls(calls)).toHaveLength(1));
    expect(submitCalls(calls)[0].raw).toBe('{"data":{"memo":"x"}}');
  });
});

describe('two-page X-Link form: the partial save response', () => {
  const twoPageFields = [
    { name: 'q1', label: 'Q1', type: 'radio', required: true, options: ['A', 'B'] },
    { name: 'memo', label: 'メモ', type: 'text' },
    { name: 'x_username', label: 'X ID', type: 'text', required: true },
  ];
  const page2Hidden = () => document.getElementById('form-page-2')!.hidden;
  const REOPEN = 'フォームが更新されました。開き直してください';

  async function openAndPressNext(partialResponse?: () => Response) {
    const mounted = await mountForm(formDef(twoPageFields, { hasSubmitWebhook: true }), undefined, partialResponse);
    chooseRadio('q1', 'A');
    typeInto('memo', '<b>メモ</b>');
    submitForm('survey-form');
    return mounted;
  }

  test('① the dedicated 400 (PARTIAL_NOT_AVAILABLE): stays on page 1 and asks to reopen', async () => {
    const { calls } = await openAndPressNext(() =>
      jsonResponse({
        success: false,
        error: 'Partial save is only available for two-page X-Link forms',
        code: 'PARTIAL_NOT_AVAILABLE',
      }, 400),
    );

    await vi.waitFor(() => expect(document.querySelector('.form-error-msg')?.textContent).toBe(REOPEN));
    expect(calls.filter((c) => c.url === '/api/forms/form-1/partial')).toHaveLength(1);
    expect(page2Hidden()).toBe(true);
    expect(document.getElementById('form-page-1')!.hidden).toBe(false);
    // The button can be used again, and the answers stay on screen.
    const nextBtn = document.getElementById('nextBtn') as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.textContent).toBe('次へ →');
    expect((controlsNamed('memo')[0] as HTMLInputElement).value).toBe('<b>メモ</b>');
    // The message is text, not HTML.
    expect(document.querySelector('.form-error-msg')!.children).toHaveLength(0);
  });

  test.each([
    ['② 500 (e.g. a temporary metadata write failure)', () => jsonResponse({ success: false, error: 'Internal server error' }, 500)],
    ['③ another 400 without the dedicated code', () => jsonResponse({ success: false, error: 'Bad request' }, 400)],
    ['a 400 whose body is not JSON', () => new Response('Bad Request', { status: 400 })],
    ['a 404', () => jsonResponse({ success: false, error: 'Form not found' }, 404)],
  ])('%s: moves on to page 2, as before', async (_label, partialResponse) => {
    await openAndPressNext(partialResponse);
    await vi.waitFor(() => expect(page2Hidden()).toBe(false));
    expect(document.querySelector('.form-error-msg')).toBeNull();
  });

  test('④ 200: moves to page 2 with the same partial JSON as before', async () => {
    const { calls } = await mountForm(formDef(twoPageFields, { hasSubmitWebhook: true }));
    chooseRadio('q1', 'B');
    typeInto('memo', ' memo ');
    submitForm('survey-form');

    await vi.waitFor(() => expect(page2Hidden()).toBe(false));
    const partial = calls.filter((c) => c.url === '/api/forms/form-1/partial');
    expect(partial).toHaveLength(1);
    expect(partial[0].raw).toBe('{"data":{"q1":"B","memo":"memo"}}');
    expect(document.querySelector('.form-error-msg')).toBeNull();
  });

  test('⑤ a network failure (fetch throws): still moves on, as before', async () => {
    await openAndPressNext(() => { throw new TypeError('Failed to fetch'); });
    await vi.waitFor(() => expect(page2Hidden()).toBe(false));
    expect(document.querySelector('.form-error-msg')).toBeNull();
  });
});
