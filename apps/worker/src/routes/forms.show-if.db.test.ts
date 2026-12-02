/**
 * showIf run-time decision on the real schema (bootstrap.sql in SQLite through
 * the D1 test adapter, real @line-crm/db, real forms / webinars routes).
 *
 * Save-time checks refuse showIf together with a webhook or a webinar CTA,
 * but they are not atomic: a webinar CTA can be linked at the same moment
 * showIf is added. The source of truth is therefore the run-time decision
 * (showIfEnabled: showIf present, no webhook, no webinar CTA), taken from the
 * DB state at GET / submit time. When the combination slips through, showIf
 * just turns off and the form behaves exactly as before.
 *
 * PUT /api/forms/:id is the unconditional update of 9c089f1 again (no 409).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';
import { sqliteD1 } from '../test-support/sqlite-d1.js';

vi.mock('../services/liff-auth.js', () => ({
  verifyCallerLineUserId: vi.fn(async () => 'U-real'),
}));
vi.mock('../services/local-line-proxy.js', () => ({
  dispatchLineProxyLocally: vi.fn(async () => new Response(null, { status: 200 })),
}));

import { forms } from './forms.js';
import { webinarRoutes } from './webinars.js';

const schema = readFileSync(
  fileURLToPath(new URL('../../../../packages/db/bootstrap.sql', import.meta.url).href),
  'utf8',
);

const plainFields = [
  { name: 'topic', label: '相談テーマ', type: 'radio', required: true, options: ['AI活用', 'プログラミング'] },
  { name: 'language', label: '学びたい言語', type: 'text', required: true },
];
const showIfFields = [
  plainFields[0],
  { ...plainFields[1], showIf: { field: 'topic', in: ['プログラミング'] } },
];

function setup(initialFields: unknown[] = plainFields) {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.prepare(
    `INSERT INTO forms (id, name, fields, save_to_metadata, created_at, updated_at)
     VALUES ('form-1', '個別相談フォーム', ?, 0, '2026-01-01T00:00:00.000+09:00', '2026-01-01T00:00:00.000+09:00')`,
  ).run(JSON.stringify(initialFields));
  sqlite.prepare(
    `INSERT INTO webinars (id, title, slug, created_at, updated_at)
     VALUES ('w1', 'ウェビナー', 'w1', 'now', 'now')`,
  ).run();
  sqlite.prepare(
    `INSERT INTO friends (id, line_user_id, display_name) VALUES ('friend-1', 'U-real', 'Real User')`,
  ).run();

  // D1 wrapper: runs `interleave` right after the FIRST read of the form row,
  // i.e. after the request under test has read (and checked) the form but
  // before it writes.
  let interleave: (() => Promise<void>) | null = null;
  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement => ({
    ...stmt,
    bind: (...args: unknown[]) => wrapStatement(stmt.bind(...args)),
    first: (async (column?: string) => {
      const row = await stmt.first(column as string);
      const hook = interleave;
      if (hook) {
        interleave = null;
        await hook();
      }
      return row;
    }) as D1PreparedStatement['first'],
    run: stmt.run.bind(stmt),
    all: stmt.all.bind(stmt),
    raw: stmt.raw.bind(stmt),
  }) as D1PreparedStatement;
  const wrapped = {
    prepare: (sql: string) => {
      const stmt = db.prepare(sql);
      return /FROM forms WHERE id = \?/.test(sql) ? wrapStatement(stmt) : stmt;
    },
    // The test adapter has no batch(); run the statements in order.
    batch: async (stmts: D1PreparedStatement[]) => {
      const results = [];
      for (const stmt of stmts) results.push(await stmt.run());
      return results;
    },
  } as unknown as D1Database;

  const app = new Hono<Env>();
  app.route('/', forms);
  app.route('/', webinarRoutes);
  const bindings = {
    DB: wrapped,
    LINE_CHANNEL_ACCESS_TOKEN: 'line-token',
    WORKER_URL: 'https://worker.example.test',
  } as Env['Bindings'];
  const json = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, bindings);
  const putForm = (body: Record<string, unknown>) => json('PUT', '/api/forms/form-1', body);
  const linkCta = () =>
    json('PUT', '/api/webinars/w1/ctas', {
      ctas: [{ atSeconds: 60, kind: 'form', title: '個別相談', buttonLabel: '申し込む', formId: 'form-1' }],
    });
  const publicFlag = async () =>
    ((await (await json('GET', '/api/forms/form-1')).json()) as { data: { showIfEnabled: boolean } }).data
      .showIfEnabled;
  const currentFormVersion = async () =>
    ((await (await json('GET', '/api/forms/form-1')).json()) as { data: { formVersion: string } }).data
      .formVersion;
  // Like a LIFF screen opened just now (current formVersion), unless a mark
  // (or null = none, like the webinar player) is given.
  const submit = async (data: Record<string, unknown>, formVersion?: string | null) => {
    const mark = formVersion === undefined ? await currentFormVersion() : formVersion;
    return json('POST', '/api/forms/form-1/submit', mark === null ? { data } : { data, formVersion: mark });
  };
  const savedData = () =>
    (sqlite.prepare('SELECT data FROM form_submissions ORDER BY created_at').all() as Array<{ data: string }>)
      .map((r) => JSON.parse(r.data) as Record<string, unknown>);
  const setInterleave = (fn: () => Promise<void>) => { interleave = fn; };
  // webinar_ctas has no FK to a real webinar row in this fixture otherwise.
  sqlite.exec('PRAGMA foreign_keys = OFF');
  return { sqlite, putForm, linkCta, publicFlag, submit, savedData, setInterleave, currentFormVersion };
}

describe('PUT /api/forms/:id is the unconditional update of 9c089f1 again', () => {
  test('concurrent unrelated updates both succeed (no 409), last write wins as in 9c089f1', async () => {
    const { putForm, sqlite, setInterleave } = setup();
    let renameStatus = 0;
    // The rename lands after the other request's updateForm() read the row.
    setInterleave(async () => {
      renameStatus = (await putForm({ name: 'renamed' })).status;
    });
    const other = await putForm({ description: 'from the other admin' });

    expect(renameStatus).toBe(200);
    expect(other.status).toBe(200);
    // updateForm() of 9c089f1 rewrites every column from the row it read, so
    // the later writer's view wins (unchanged behaviour; no conflict error).
    expect(sqlite.prepare('SELECT name, description FROM forms WHERE id = ?').get('form-1'))
      .toEqual({ name: '個別相談フォーム', description: 'from the other admin' });
  });

  test('PUT on a missing form is 404', async () => {
    const { sqlite, putForm } = setup();
    sqlite.prepare('DELETE FROM forms').run();
    const res = await putForm({ name: 'x' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ success: false, error: 'Form not found' });
  });
});

describe('the run-time decision turns showIf off when a webinar CTA slips through', () => {
  test('CTA linking and the showIf edit race; both pass their checks, and showIf turns off', async () => {
    const { linkCta, putForm, publicFlag, submit, savedData, setInterleave } = setup();

    // The webinar route reads the form (still without showIf) and passes its
    // check; before it writes, the form gets showIf (no CTA yet → passes too).
    let putStatus = 0;
    setInterleave(async () => {
      putStatus = (await putForm({ fields: showIfFields })).status;
    });
    const cta = await linkCta();
    expect(putStatus).toBe(200);
    expect(cta.status).toBe(200); // the combination exists now

    // Run time: showIf does not take effect.
    expect(await publicFlag()).toBe(false);
    // Every required field is required again (the hidden branch included)…
    const missing = await submit({ topic: 'AI活用' });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: string }).error).toBe('学びたい言語 は必須項目です');
    // …and nothing is dropped.
    const ok = await submit({ topic: 'AI活用', language: 'Python' });
    expect(ok.status).toBe(201);
    expect(savedData()).toEqual([{ topic: 'AI活用', language: 'Python' }]);
  });

  test('without a CTA, the same form uses showIf; adding a CTA later turns it off', async () => {
    const { linkCta, sqlite, publicFlag, submit, savedData } = setup(showIfFields);

    expect(await publicFlag()).toBe(true);
    const branchHidden = await submit({ topic: 'AI活用', language: 'dropped' });
    expect(branchHidden.status).toBe(201);
    expect(savedData()).toEqual([{ topic: 'AI活用' }]);

    // The save-time check refuses linking a showIf form…
    const refused = await linkCta();
    expect(refused.status).toBe(400);
    // …but if the link exists anyway (written some other way), run time wins.
    sqlite.prepare(
      `INSERT INTO webinar_ctas (id, webinar_id, at_seconds, kind, title, button_label, form_id, created_at, updated_at)
       VALUES ('cta-1', 'w1', 60, 'form', '個別相談', '申し込む', 'form-1', 'now', 'now')`,
    ).run();
    expect(await publicFlag()).toBe(false);
    expect((await submit({ topic: 'AI活用' })).status).toBe(400);
  });

  test('a webhook set directly on a showIf form also turns showIf off at run time', async () => {
    const { sqlite, publicFlag, submit } = setup(showIfFields);
    sqlite.prepare("UPDATE forms SET on_submit_webhook_url = 'https://hook.example.test/x' WHERE id = 'form-1'").run();
    expect(await publicFlag()).toBe(false);
    const res = await submit({ topic: 'AI活用' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('学びたい言語 は必須項目です');
  });
});

describe('a screen left open while the definition changes (DA round 5, M1)', () => {
  const CHANGED = 'フォームが更新されました。開き直してください';
  const insertCta = (sqlite: ReturnType<typeof setup>['sqlite']) =>
    sqlite.prepare(
      `INSERT INTO webinar_ctas (id, webinar_id, at_seconds, kind, title, button_label, form_id, created_at, updated_at)
       VALUES ('cta-1', 'w1', 60, 'form', '個別相談', '申し込む', 'form-1', 'now', 'now')`,
    ).run();

  test('webinar player opened with every field; CTA removed and showIf added; its submit is 409 and nothing is lost silently', async () => {
    const { sqlite, putForm, publicFlag, submit, savedData } = setup();
    insertCta(sqlite);
    // The webinar player shows every field and sends no formVersion.
    const answers = { topic: 'AI活用', language: 'Python' };

    // The admin unlinks the CTA, then adds showIf (both accepted).
    sqlite.prepare('DELETE FROM webinar_ctas').run();
    expect((await putForm({ fields: showIfFields })).status).toBe(200);
    expect(await publicFlag()).toBe(true);

    const res = await submit(answers, null);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(CHANGED);
    expect(savedData()).toEqual([]);
  });

  test('LIFF screen opened while showIf was on; a CTA gets linked; its submit is 409', async () => {
    const { sqlite, submit, savedData, currentFormVersion } = setup(showIfFields);
    const mark = await currentFormVersion();
    insertCta(sqlite);

    const res = await submit({ topic: 'AI活用' }, mark);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(CHANGED);
    expect(savedData()).toEqual([]);
  });

  test('LIFF screen opened before a fields edit; its submit is 409; reopening works', async () => {
    const { putForm, submit, savedData, currentFormVersion } = setup(showIfFields);
    const staleMark = await currentFormVersion();
    expect((await putForm({ fields: [...showIfFields, { name: 'memo', label: 'メモ', type: 'text' }] })).status).toBe(200);

    expect((await submit({ topic: 'AI活用' }, staleMark)).status).toBe(409);
    expect(savedData()).toEqual([]);
    // Reopened screen (fresh mark) goes through.
    expect((await submit({ topic: 'AI活用' })).status).toBe(201);
    expect(savedData()).toEqual([{ topic: 'AI活用' }]);
  });
});

describe('formVersion follows the definition, not answer saving (DA round 6, H1)', () => {
  test('two screens opened with the same version submit one after the other: both 201', async () => {
    const { sqlite, submit, savedData, currentFormVersion } = setup(showIfFields);
    // Both people open the form now; neither screen re-fetches before sending.
    const markA = await currentFormVersion();
    const markB = await currentFormVersion();
    expect(markB).toBe(markA);
    const row = () => sqlite.prepare('SELECT submit_count, updated_at FROM forms WHERE id = ?').get('form-1') as {
      submit_count: number;
      updated_at: string;
    };
    const before = row();

    expect((await submit({ topic: 'AI活用' }, markA)).status).toBe(201);
    // Saving A's answer bumped submit_count and updated_at…
    const after = row();
    expect(after.submit_count).toBe(before.submit_count + 1);
    expect(after.updated_at).not.toBe(before.updated_at);
    // …but B's screen (same definition) still goes through.
    expect((await submit({ topic: 'プログラミング', language: 'Python' }, markB)).status).toBe(201);
    expect(await currentFormVersion()).toBe(markA);
    expect(savedData()).toEqual([{ topic: 'AI活用' }, { topic: 'プログラミング', language: 'Python' }]);
  });

  test('editing the fields still makes a screen opened before the edit get 409', async () => {
    const { putForm, submit, savedData, currentFormVersion } = setup(showIfFields);
    const mark = await currentFormVersion();
    const edited = [showIfFields[0], { ...showIfFields[1], label: '学びたいプログラミング言語' }];
    expect((await putForm({ fields: edited })).status).toBe(200);

    const res = await submit({ topic: 'AI活用' }, mark);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('フォームが更新されました。開き直してください');
    expect(savedData()).toEqual([]);
  });
});
