/**
 * showIf × webhook invariant under concurrent PUTs, on the real schema
 * (bootstrap.sql in SQLite through the D1 test adapter, real @line-crm/db).
 *
 * The race (DA round 3, M1): two admins update the same form at once. A adds
 * showIf fields, B adds a submit webhook. Each request alone is valid, but if
 * both read the original row before either writes, the result would combine
 * showIf and a webhook. The PUT now writes with an optimistic lock, so the
 * one that read a stale row gets 409 and nothing is combined.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../index.js';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import { forms } from './forms.js';

const schema = readFileSync(
  fileURLToPath(new URL('../../../../packages/db/bootstrap.sql', import.meta.url).href),
  'utf8',
);

const plainFields = [
  { name: 'topic', label: '相談テーマ', type: 'radio', options: ['AI活用', 'プログラミング'] },
  { name: 'language', label: '学びたい言語', type: 'text' },
];
const showIfFields = [
  plainFields[0],
  { ...plainFields[1], showIf: { field: 'topic', in: ['プログラミング'] } },
];
const WEBHOOK = 'https://hook.example.test/check';

function setup() {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.prepare(
    `INSERT INTO forms (id, name, fields, created_at, updated_at)
     VALUES ('form-1', '個別相談フォーム', ?, '2026-01-01T00:00:00.000+09:00', '2026-01-01T00:00:00.000+09:00')`,
  ).run(JSON.stringify(plainFields));

  // A D1 wrapper that runs `interleave` right after the FIRST read of the
  // form row, i.e. after the request under test has read (and validated) the
  // row but before it writes.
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
  } as unknown as D1Database;

  const app = new Hono<Env>();
  app.route('/', forms);
  const bindings = { DB: wrapped } as Env['Bindings'];
  const put = (body: Record<string, unknown>) =>
    app.request('/api/forms/form-1', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, bindings);
  const row = () =>
    sqlite.prepare('SELECT fields, on_submit_webhook_url FROM forms WHERE id = ?').get('form-1') as {
      fields: string;
      on_submit_webhook_url: string | null;
    };
  const setInterleave = (fn: () => Promise<void>) => { interleave = fn; };
  return { sqlite, put, row, setInterleave };
}

describe('concurrent PUT /api/forms/:id keeps showIf and a webhook apart', () => {
  test('B (webhook) read the old row; A (showIf fields) wrote in between → B gets 409, nothing combined', async () => {
    const { put, row, setInterleave } = setup();
    let aStatus = 0;
    setInterleave(async () => {
      aStatus = (await put({ fields: showIfFields })).status;
    });

    const b = await put({ onSubmitWebhookUrl: WEBHOOK });

    expect(aStatus).toBe(200);
    expect(b.status).toBe(409);
    expect(row()).toEqual({ fields: JSON.stringify(showIfFields), on_submit_webhook_url: null });
  });

  test('A (showIf fields) read the old row; B (webhook) wrote in between → A gets 409, nothing combined', async () => {
    const { put, row, setInterleave } = setup();
    let bStatus = 0;
    setInterleave(async () => {
      bStatus = (await put({ onSubmitWebhookUrl: WEBHOOK })).status;
    });

    const a = await put({ fields: showIfFields });

    expect(bStatus).toBe(200);
    expect(a.status).toBe(409);
    expect(row()).toEqual({ fields: JSON.stringify(plainFields), on_submit_webhook_url: WEBHOOK });
  });

  test('one after the other, the second request is validated against the new row (400)', async () => {
    const { put, row } = setup();
    expect((await put({ fields: showIfFields })).status).toBe(200);
    const second = await put({ onSubmitWebhookUrl: WEBHOOK });
    expect(second.status).toBe(400);
    expect(row()).toEqual({ fields: JSON.stringify(showIfFields), on_submit_webhook_url: null });
  });

  test('an unrelated concurrent update (rename) also makes the stale request 409', async () => {
    const { put, sqlite, setInterleave } = setup();
    let renameStatus = 0;
    setInterleave(async () => {
      renameStatus = (await put({ name: 'renamed' })).status;
    });
    const stale = await put({ description: 'stale write' });
    expect(renameStatus).toBe(200);
    expect(stale.status).toBe(409);
    expect(sqlite.prepare('SELECT name, description FROM forms WHERE id = ?').get('form-1'))
      .toEqual({ name: 'renamed', description: null });
  });

  test('a form used by a webinar CTA cannot get showIf (real webinar_ctas lookup)', async () => {
    const { put, sqlite, row } = setup();
    sqlite.exec('PRAGMA foreign_keys = OFF');
    sqlite.prepare(
      `INSERT INTO webinar_ctas (id, webinar_id, at_seconds, kind, title, button_label, form_id, created_at, updated_at)
       VALUES ('cta-1', 'webinar-1', 60, 'form', '個別相談', '申し込む', 'form-1', 'now', 'now')`,
    ).run();

    const res = await put({ fields: showIfFields });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/webinar CTA/);
    expect(row().fields).toBe(JSON.stringify(plainFields));

    // Fields without showIf are still accepted for that form.
    expect((await put({ fields: plainFields })).status).toBe(200);
  });

  test('PUT on a missing form is 404', async () => {
    const { sqlite, put } = setup();
    sqlite.prepare('DELETE FROM forms').run();
    expect((await put({ name: 'x' })).status).toBe(404);
  });
});
