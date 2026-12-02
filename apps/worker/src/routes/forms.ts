import { Hono, type Context } from 'hono';
import {
  getForms,
  getFormsWithStats,
  getFormById,
  createForm,
  updateForm,
  isFormUsedByWebinar,
  deleteForm,
  getFormSubmissions,
  createFormSubmission,
  getFriendByLineUserId,
  getFriendById,
  getLineAccountById,
  jstNow,
  resolveDefaultLineAccount,
} from '@line-crm/db';
import { enrollFriendInScenario } from '@line-crm/db';
import { attachTagAndFireSideEffects } from '../services/friend-tag-attach.js';
import { verifyCallerLineUserId } from '../services/liff-auth.js';
import { pushViaHarnessProxy } from '../services/line-proxy-send.js';
import { dispatchLineProxyLocally } from '../services/local-line-proxy.js';
import type {
  Form as DbForm,
  FormSubmission as DbFormSubmission,
  FormUsedByAccount,
  Friend as DbFriend,
} from '@line-crm/db';
import type { Env } from '../index.js';
import { awardActivityMileage } from '../services/activity-mileage.js';
import {
  canonicalJson,
  conditionsEnabled,
  fieldDefinitionError,
  evaluateFormVisibility,
  formHasConditions,
  normalizeAnswer,
  PARTIAL_NOT_AVAILABLE_CODE,
  validateAnswerOptions,
  validateAnswerShapes,
  validateFieldConditions,
} from '../lib/form-visibility.js';

const forms = new Hono<Env>();

function optionalExecutionCtx(c: Context<Env>): ExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    // Hono unit tests do not provide a Workers ExecutionContext.
    return undefined;
  }
}

async function resolveFriendAccessToken(
  db: D1Database,
  friend: DbFriend,
  defaultAccessToken: string,
): Promise<string> {
  const accountId = friend.line_account_id ?? null;
  if (!accountId) return defaultAccessToken;
  const account = await getLineAccountById(db, accountId);
  return account?.channel_access_token ?? defaultAccessToken;
}

/**
 * フォームの公開 URL（LIFF URL）を組み立てる。
 *
 * ホスト直下（`https://<host>/?page=form&id=...`）では **liff.init が完了せず
 * 永遠に読み込み中になる** — クライアントは `liffId` をクエリから読む設計で、
 * その値は `line_accounts` にしか無いため。正しくは liff.line.me 経由で開く。
 *
 * これをレスポンスに含めていなかったせいで、AI エージェントが自力で URL を
 * 組み立てて動かない画面を作る事故が起きた（2026-08-25 の実戦報告）。
 * `liffId` 未設定（LIFF 未構成）のテナントでは null を返す。
 */
function formPublicUrl(liffId: string | null | undefined, formId: string): string | null {
  if (!liffId) return null;
  return `https://liff.line.me/${liffId}?page=form&id=${formId}`;
}

function serializeForm(
  row: DbForm,
  extra?: { lastSubmittedAt?: string | null; usedByAccounts?: FormUsedByAccount[]; liffId?: string | null },
) {
  return {
    id: row.id,
    /** 公開 URL（LIFF）。LIFF 未設定なら null。ホスト直下の URL では動かない。 */
    formUrl: formPublicUrl(extra?.liffId, row.id),
    name: row.name,
    description: row.description,
    fields: JSON.parse(row.fields || '[]') as unknown[],
    onSubmitTagId: row.on_submit_tag_id,
    onSubmitScenarioId: row.on_submit_scenario_id,
    onSubmitMessageType: row.on_submit_message_type,
    onSubmitMessageContent: row.on_submit_message_content,
    onSubmitWebhookUrl: row.on_submit_webhook_url,
    onSubmitWebhookHeaders: row.on_submit_webhook_headers,
    onSubmitWebhookFailMessage: row.on_submit_webhook_fail_message,
    saveToMetadata: Boolean(row.save_to_metadata),
    isActive: Boolean(row.is_active),
    submitCount: row.submit_count,
    ogTitle: row.og_title,
    ogDescription: row.og_description,
    ogImageUrl: row.og_image_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSubmittedAt: extra?.lastSubmittedAt ?? null,
    usedByAccounts: extra?.usedByAccounts ?? [],
  };
}

function publicWebhookConfig(row: DbForm): {
  hasSubmitWebhook: boolean;
  webhookOrigin: string | null;
  webhookGateId: string | null;
} {
  if (!row.on_submit_webhook_url) {
    return { hasSubmitWebhook: false, webhookOrigin: null, webhookGateId: null };
  }

  try {
    const url = new URL(row.on_submit_webhook_url);
    const gateMatch = url.pathname.match(/\/engagement-gates\/([^/]+)\/verify\/?$/);
    return {
      hasSubmitWebhook: true,
      // The LIFF client needs the service origin for its public replier/verify
      // UX. Never expose the stored path, query string, or secret headers.
      webhookOrigin: url.origin,
      webhookGateId: gateMatch ? decodeURIComponent(gateMatch[1]) : null,
    };
  } catch {
    return { hasSubmitWebhook: true, webhookOrigin: null, webhookGateId: null };
  }
}

/** The stored fields JSON as an array (invalid or non-array → []). */
function parseStoredFields(fieldsJson: string | null | undefined): unknown[] {
  try {
    const parsed: unknown = JSON.parse(fieldsJson || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Whether showIf takes effect on this form right now — the single source of
 * truth for the LIFF client (via the public GET's `showIfEnabled`) and for
 * submit. True only when the fields have a showIf, there is no submit webhook
 * and no webinar CTA links to the form. Decided from the DB state at the time
 * of the request, so a webhook or CTA added later (even concurrently with a
 * showIf edit) simply turns showIf off; nothing is dropped then.
 */
async function showIfEnabledFor(db: D1Database, form: DbForm, fields: unknown[]): Promise<boolean> {
  const hasSubmitWebhook = Boolean(form.on_submit_webhook_url);
  if (hasSubmitWebhook || !formHasConditions(fields)) return false;
  const definitionError = fieldDefinitionError(fields);
  if (definitionError) {
    // The definition would not pass today's save-time check (saved by an
    // older worker or written to the DB directly), so showIf stays off and
    // the form behaves as 9c089f1. One line so it can be fixed; the message
    // names the form and its fields only, never answers or secrets.
    console.warn(`[forms] showIf disabled for form ${form.id}: ${definitionError}; fix the form definition`);
    return false;
  }
  const usedByWebinar = await isFormUsedByWebinar(db, form.id);
  return conditionsEnabled(fields, { hasSubmitWebhook, usedByWebinar });
}

/** Message returned (409) when the screen was built from an outdated definition. */
const FORM_CHANGED_MESSAGE = 'フォームが更新されました。開き直してください';

/**
 * Mark of the definition a LIFF screen was built from: `v2:<1|0>:<hash>`,
 * where 1/0 is whether showIf took effect and the hash is the first 16 hex
 * digits of SHA-256 over the canonical JSON of `fields` (everything display
 * and submit checks depend on). Returned by the public GET and sent back on
 * submit. It changes when the fields change or a webhook / webinar CTA turns
 * showIf on or off — but not when answers are saved (submit_count and
 * updated_at change on every submit, so they are deliberately not part of it).
 */
async function formVersionMark(fields: unknown[], showIfEnabled: boolean): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(fields)));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `v2:${showIfEnabled ? 1 : 0}:${hex.slice(0, 16)}`;
}

function serializePublicForm(
  row: DbForm,
  consultationWebinarSlug: string | null = null,
  showIfEnabled = false,
  formVersion: string | null = null,
) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    fields: JSON.parse(row.fields || '[]') as unknown[],
    isActive: Boolean(row.is_active),
    onSubmitMessageContent: row.on_submit_message_content,
    onSubmitWebhookFailMessage: row.on_submit_webhook_fail_message,
    // When this form belongs to an active webinar consultation funnel, the
    // LIFF form can switch directly to the same slot picker used by the live
    // CTA. The slug is public routing information; menu/staff IDs remain
    // server-side authorities and are never accepted from the browser.
    consultationWebinarSlug,
    // The server's run-time decision (showIfEnabledFor). The LIFF client
    // follows only this flag; older clients ignore it and show every field.
    showIfEnabled,
    // Sent back on submit; a showIf form refuses answers built from another
    // version of the definition (409, FORM_CHANGED_MESSAGE).
    formVersion,
    ...publicWebhookConfig(row),
  };
}

async function consultationWebinarSlugForForm(
  db: D1Database,
  formId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT w.slug
         FROM webinar_ctas wc
         INNER JOIN webinars w
           ON w.id = wc.webinar_id AND w.status = 'active'
         INNER JOIN webinar_followup_configs cfg
           ON cfg.webinar_id = w.id
          AND cfg.is_active = 1
          AND cfg.booking_menu_id IS NOT NULL
        WHERE wc.form_id = ?
        ORDER BY datetime(COALESCE(cfg.stage_enabled_at, cfg.enabled_at)) DESC,
                 datetime(w.updated_at) DESC
        LIMIT 1`,
    )
    .bind(formId)
    .first<{ slug: string }>();
  return row?.slug ?? null;
}

function serializeSubmission(row: DbFormSubmission & { friend_name?: string | null }) {
  return {
    id: row.id,
    formId: row.form_id,
    friendId: row.friend_id,
    friendName: row.friend_name || null,
    data: JSON.parse(row.data || '{}') as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

// GET /api/forms — list all forms (with submission stats + delivering accounts)
forms.get('/api/forms', async (c) => {
  try {
    const items = await getFormsWithStats(c.env.DB);
    const liffId = (await resolveDefaultLineAccount(c.env.DB))?.liff_id ?? null;
    return c.json({
      success: true,
      data: items.map((row) =>
        serializeForm(row, {
          lastSubmittedAt: row.last_submitted_at,
          usedByAccounts: row.used_by_accounts,
          liffId,
        }),
      ),
    });
  } catch (err) {
    console.error('GET /api/forms error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/forms/:id — get form
forms.get('/api/forms/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const form = await getFormById(c.env.DB, id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    let data;
    if (c.get('staff')) {
      data = serializeForm(form, { liffId: (await resolveDefaultLineAccount(c.env.DB))?.liff_id ?? null });
    } else {
      const slug = await consultationWebinarSlugForForm(c.env.DB, id);
      const fields = parseStoredFields(form.fields);
      // If this lookup fails, the GET fails (500) rather than serving the
      // form with showIfEnabled: false.
      const showIfEnabled = await showIfEnabledFor(c.env.DB, form, fields);
      data = serializePublicForm(form, slug, showIfEnabled, await formVersionMark(fields, showIfEnabled));
    }
    return c.json({ success: true, data });
  } catch (err) {
    console.error('GET /api/forms/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/forms — create form
forms.post('/api/forms', async (c) => {
  try {
    const body = await c.req.json<{
      name: string;
      description?: string | null;
      fields?: unknown[];
      onSubmitTagId?: string | null;
      onSubmitScenarioId?: string | null;
      onSubmitMessageType?: 'text' | 'flex' | null;
      onSubmitMessageContent?: string | null;
      onSubmitWebhookUrl?: string | null;
      onSubmitWebhookHeaders?: string | null;
      onSubmitWebhookFailMessage?: string | null;
      saveToMetadata?: boolean;
      ogTitle?: string | null;
      ogDescription?: string | null;
      ogImageUrl?: string | null;
    }>();

    if (!body.name) {
      return c.json({ success: false, error: 'name is required' }, 400);
    }
    const conditionError = validateFieldConditions(body.fields, {
      hasSubmitWebhook: Boolean(body.onSubmitWebhookUrl),
    });
    if (conditionError) {
      return c.json({ success: false, error: conditionError }, 400);
    }

    const form = await createForm(c.env.DB, {
      name: body.name,
      description: body.description ?? null,
      fields: JSON.stringify(body.fields ?? []),
      onSubmitTagId: body.onSubmitTagId ?? null,
      onSubmitScenarioId: body.onSubmitScenarioId ?? null,
      onSubmitMessageType: body.onSubmitMessageType ?? null,
      onSubmitMessageContent: body.onSubmitMessageContent ?? null,
      onSubmitWebhookUrl: body.onSubmitWebhookUrl ?? null,
      onSubmitWebhookHeaders: body.onSubmitWebhookHeaders ?? null,
      onSubmitWebhookFailMessage: body.onSubmitWebhookFailMessage ?? null,
      saveToMetadata: body.saveToMetadata,
      ogTitle: body.ogTitle ?? null,
      ogDescription: body.ogDescription ?? null,
      ogImageUrl: body.ogImageUrl ?? null,
    });

    const liffId = (await resolveDefaultLineAccount(c.env.DB))?.liff_id ?? null;
    return c.json({ success: true, data: serializeForm(form, { liffId }) }, 201);
  } catch (err) {
    console.error('POST /api/forms error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// PUT /api/forms/:id — update form
forms.put('/api/forms/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const body = await c.req.json<{
      name?: string;
      description?: string | null;
      fields?: unknown[];
      onSubmitTagId?: string | null;
      onSubmitScenarioId?: string | null;
      onSubmitMessageType?: 'text' | 'flex' | null;
      onSubmitMessageContent?: string | null;
      onSubmitWebhookUrl?: string | null;
      onSubmitWebhookHeaders?: string | null;
      onSubmitWebhookFailMessage?: string | null;
      saveToMetadata?: boolean;
      isActive?: boolean;
      ogTitle?: string | null;
      ogDescription?: string | null;
      ogImageUrl?: string | null;
    }>();

    // Early warning only (not atomic): refuse an update that would combine
    // showIf with a submit webhook or a webinar CTA. Whether showIf actually
    // takes effect is decided at run time from the form's state at that
    // moment (showIfEnabledFor), so a combination that slips past this check
    // through concurrent writes just turns showIf off.
    const sendsShowIf = Array.isArray(body.fields) && formHasConditions(body.fields);
    if (sendsShowIf || Boolean(body.onSubmitWebhookUrl)) {
      const current = await getFormById(c.env.DB, id);
      if (current) {
        let nextFields: unknown = body.fields;
        if (nextFields === undefined) {
          try {
            nextFields = JSON.parse(current.fields || '[]');
          } catch {
            nextFields = [];
          }
        }
        const nextWebhook =
          body.onSubmitWebhookUrl !== undefined ? body.onSubmitWebhookUrl : current.on_submit_webhook_url;
        const conditionError = validateFieldConditions(nextFields, {
          hasSubmitWebhook: Boolean(nextWebhook),
        });
        if (conditionError) {
          return c.json({ success: false, error: conditionError }, 400);
        }
        if (sendsShowIf && (await isFormUsedByWebinar(c.env.DB, id))) {
          return c.json(
            { success: false, error: 'fields: showIf cannot be used on a form that a webinar CTA uses' },
            400,
          );
        }
      }
    }

    // Only include fields that were explicitly sent (avoid undefined → null conversion)
    const updates: Record<string, unknown> = {};
    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.fields !== undefined) updates.fields = JSON.stringify(body.fields);
    if (body.onSubmitTagId !== undefined) updates.onSubmitTagId = body.onSubmitTagId;
    if (body.onSubmitScenarioId !== undefined) updates.onSubmitScenarioId = body.onSubmitScenarioId;
    if (body.onSubmitMessageType !== undefined) updates.onSubmitMessageType = body.onSubmitMessageType;
    if (body.onSubmitMessageContent !== undefined) updates.onSubmitMessageContent = body.onSubmitMessageContent;
    if (body.onSubmitWebhookUrl !== undefined) updates.onSubmitWebhookUrl = body.onSubmitWebhookUrl;
    if (body.onSubmitWebhookHeaders !== undefined) updates.onSubmitWebhookHeaders = body.onSubmitWebhookHeaders;
    if (body.onSubmitWebhookFailMessage !== undefined) updates.onSubmitWebhookFailMessage = body.onSubmitWebhookFailMessage;
    if (body.saveToMetadata !== undefined) updates.saveToMetadata = body.saveToMetadata;
    if (body.isActive !== undefined) updates.isActive = body.isActive;
    if (body.ogTitle !== undefined) updates.ogTitle = body.ogTitle;
    if (body.ogDescription !== undefined) updates.ogDescription = body.ogDescription;
    if (body.ogImageUrl !== undefined) updates.ogImageUrl = body.ogImageUrl;

    const updated = await updateForm(c.env.DB, id, updates as any);

    if (!updated) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }

    const liffId = (await resolveDefaultLineAccount(c.env.DB))?.liff_id ?? null;
    return c.json({ success: true, data: serializeForm(updated, { liffId }) });
  } catch (err) {
    console.error('PUT /api/forms/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// DELETE /api/forms/:id
forms.delete('/api/forms/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const form = await getFormById(c.env.DB, id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    await deleteForm(c.env.DB, id);
    return c.json({ success: true, data: null });
  } catch (err) {
    console.error('DELETE /api/forms/:id error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// GET /api/forms/:id/submissions — list submissions
forms.get('/api/forms/:id/submissions', async (c) => {
  try {
    const id = c.req.param('id');
    const form = await getFormById(c.env.DB, id);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    const submissions = await getFormSubmissions(c.env.DB, id);
    return c.json({ success: true, data: submissions.map(serializeSubmission) });
  } catch (err) {
    console.error('GET /api/forms/:id/submissions error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/forms/:id/opened — record form open event (public, used by LIFF)
forms.post('/api/forms/:id/opened', async (c) => {
  try {
    const formId = c.req.param('id');
    // Open analytics may remain anonymous, but a caller can only attribute an
    // open to the LINE identity proven by its ID token. Body-supplied customer
    // IDs are intentionally ignored.
    const lineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
    const friend = lineUserId
      ? await getFriendByLineUserId(c.env.DB, lineUserId)
      : null;

    const now = jstNow();
    await c.env.DB.prepare(
      'INSERT INTO form_opens (id, form_id, friend_id, friend_name, opened_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(
      crypto.randomUUID(),
      formId,
      friend?.id ?? null,
      friend?.display_name ?? null,
      now,
    ).run();

    return c.json({ success: true });
  } catch (err) {
    console.error('POST /api/forms/:id/opened error:', err);
    return c.json({ success: true }); // non-blocking, always succeed
  }
});

// POST /api/forms/:id/partial — save survey answers without x_username (public, used by LIFF page 1)
forms.post('/api/forms/:id/partial', async (c) => {
  try {
    const body = await c.req.json<{ data?: Record<string, unknown> }>();
    const lineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
    if (!lineUserId) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }

    const friend = await getFriendByLineUserId(c.env.DB, lineUserId);

    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }

    // Partial saves are tied to a real form, and only that form's own field
    // names are merged into the friend's metadata (unknown keys are dropped).
    const form = await getFormById(c.env.DB, c.req.param('id'));
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    let fields: unknown = [];
    try {
      fields = JSON.parse(form.fields || '[]');
    } catch {
      fields = [];
    }
    if (!Array.isArray(fields)) fields = [];
    const fieldList = fields as unknown[];

    // Partial saves exist only for the two-page X-Link form (an x_username
    // field and a submit webhook); the LIFF client calls /partial for nothing
    // else. A form where showIf takes effect never has a webhook, so it can
    // never receive a partial save.
    const isTwoPageForm =
      Boolean(form.on_submit_webhook_url) &&
      fieldList.some(
        (f) => f !== null && typeof f === 'object' && (f as { name?: unknown }).name === 'x_username',
      );
    if (!isTwoPageForm) {
      return c.json(
        {
          success: false,
          error: 'Partial save is only available for two-page X-Link forms',
          // Lets the two-page page tell "this form no longer takes partial
          // saves" (reopen the form) from other failures (move on as before).
          code: PARTIAL_NOT_AVAILABLE_CODE,
        },
        400,
      );
    }

    // Keys the LIFF page sends for each field: `surveyData[field.name]`, i.e.
    // the name converted to a string (a stored numeric name 123 arrives as
    // "123"), so compare in that same form.
    const fieldNames = new Set(
      fieldList
        .filter((f): f is { name?: unknown } => f !== null && typeof f === 'object')
        .map((f) => String(f.name)),
    );
    // Null-prototype so a defined field literally named "__proto__" is kept as
    // a key, exactly as the previous `{ ...body.data }` spread did.
    const partialData: Record<string, unknown> = Object.create(null);
    const sent: Record<string, unknown> =
      body.data !== null && typeof body.data === 'object' ? body.data : {};
    for (const key of Object.keys(sent)) {
      if (fieldNames.has(key)) partialData[key] = sent[key];
    }

    // Save survey data to friend metadata (merge with existing)
    const existingMeta = friend.metadata ? JSON.parse(friend.metadata) : {};
    const merged = { ...existingMeta, ...partialData };
    await c.env.DB.prepare(
      'UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?',
    ).bind(JSON.stringify(merged), jstNow(), friend.id).run();

    return c.json({ success: true });
  } catch (err) {
    console.error('POST /api/forms/:id/partial error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

// POST /api/forms/:id/submit — submit form (public, used by LIFF)
forms.post('/api/forms/:id/submit', async (c) => {
  try {
    const formId = c.req.param('id');
    const form = await getFormById(c.env.DB, formId);
    if (!form) {
      return c.json({ success: false, error: 'Form not found' }, 404);
    }
    if (!form.is_active) {
      return c.json({ success: false, error: 'This form is no longer accepting responses' }, 400);
    }

    const body = await c.req.json<{
      data?: Record<string, unknown>;
      trackedLinkId?: string;
      /** formVersion from the public GET the screen was built from (LIFF, showIf forms only). */
      formVersion?: unknown;
    }>();

    const submissionData = body.data ?? {};

    const lineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
    if (!lineUserId) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }
    const friend = await getFriendByLineUserId(c.env.DB, lineUserId);
    if (!friend) {
      return c.json({ success: false, error: 'Friend not found' }, 404);
    }
    const friendId = friend.id;

    const fields = JSON.parse(form.fields || '[]') as Array<{
      name: string;
      label: string;
      type: string;
      required?: boolean;
      showIf?: unknown;
    }>;

    // Conditional display (showIf) — decided now from the DB state
    // (showIfEnabledFor: showIf present, no webhook, no webinar CTA). When it
    // does not take effect, this block is skipped entirely and the form
    // behaves exactly as before: nothing is dropped, every required field is
    // required — even if the screen was opened while showIf was on.
    const showIfEnabled = Array.isArray(fields) && (await showIfEnabledFor(c.env.DB, form, fields));

    // The definition the screen was built from must still be the current one
    // when showIf is involved: either it takes effect now, or the screen was
    // built while it did (mark "v2:1:…"). Otherwise answers could be judged
    // against conditions the person never saw. Nothing is saved; reopening
    // the form loads the current definition. Forms without showIf (and
    // screens that never used it, e.g. the webinar player or older LIFF
    // screens) do not send or need the mark, exactly as before.
    const sentMark = typeof body.formVersion === 'string' ? body.formVersion : null;
    const screenUsedShowIf = sentMark !== null && sentMark.startsWith('v2:1:');
    if (
      (showIfEnabled || screenUsedShowIf) &&
      sentMark !== (await formVersionMark(Array.isArray(fields) ? fields : [], showIfEnabled))
    ) {
      return c.json({ success: false, error: FORM_CHANGED_MESSAGE }, 409);
    }
    let visible: boolean[] | null = null;
    if (showIfEnabled) {
      // Every answer sent for a defined field must have its type's shape
      // (checkbox: string[], others: string), hidden ones included, and a
      // chosen radio / select / checkbox value must be one of the options.
      const shapeError =
        validateAnswerShapes(fields, submissionData) ?? validateAnswerOptions(fields, submissionData);
      if (shapeError) {
        return c.json({ success: false, error: `Invalid answer: ${shapeError}` }, 400);
      }
      // Evaluated against the submitted answers. Answers to fields whose
      // condition is not met are dropped before anything reads
      // submissionData (storage, metadata, reply), even if the client sent them.
      const visibility = evaluateFormVisibility(fields, submissionData);
      for (const name of visibility.hiddenNames) {
        delete submissionData[name];
      }
      visible = visibility.visible;
    }

    // Validate required fields. With showIf enabled, hidden fields are not
    // required, and a blank string or an empty checkbox counts as unanswered
    // (same as the LIFF client).
    for (const [index, field] of fields.entries()) {
      if (visible && !visible[index]) continue;
      if (field.required) {
        const val = submissionData[field.name];
        const unanswered = showIfEnabled
          ? normalizeAnswer(field.type, val) === null
          : val === undefined || val === null || val === '';
        if (unanswered) {
          return c.json(
            { success: false, error: `${field.label} は必須項目です` },
            400,
          );
        }
      }
    }

    // Browser-side verification is UX only. The server always performs the
    // authoritative webhook check; client-supplied skip flags are discarded.
    delete submissionData._webhookVerified;
    delete submissionData._skipWebhook;
    let webhookData: Record<string, unknown> | null = null;
    if (form.on_submit_webhook_url) {
      const webhookResult = await callFormWebhook(form, submissionData);
      webhookData = webhookResult.data as Record<string, unknown> | null;
      if (!webhookResult.passed) {
        // Webhook rejected — send fail message and stop
        if (form.on_submit_webhook_fail_message) {
          if (friend.line_user_id) {
            try {
              const accessToken = await resolveFriendAccessToken(
                c.env.DB,
                friend,
                c.env.LINE_CHANNEL_ACCESS_TOKEN,
              );
              await pushViaHarnessProxy(
                new URL(c.req.url).origin,
                accessToken,
                friend.line_user_id,
                [{ type: 'text', text: form.on_submit_webhook_fail_message }],
                crypto.randomUUID(),
                (request) => dispatchLineProxyLocally(request, c.env, optionalExecutionCtx(c)),
              );
            } catch (e) {
              console.error('Failed to send webhook fail message:', e);
            }
          }
        }
        // Still save the submission for records
        const submission = await createFormSubmission(c.env.DB, {
          formId,
          friendId,
          data: JSON.stringify({ ...submissionData, _webhookResult: webhookResult.data }),
        });
        return c.json({ success: true, data: { ...serializeSubmission(submission), webhookPassed: false, webhookData: webhookResult.data } }, 201);
      }
    }

    // Save submission against the authenticated caller only.
    const submission = await createFormSubmission(c.env.DB, {
      formId,
      friendId,
      data: JSON.stringify(submissionData),
    });

    await awardActivityMileage(c.env.DB, {
      eventType: 'form_submitted',
      source: 'form',
      sourceEventId: submission.id,
      friendId,
      subjectKey: formId,
      metadata: { formId, formName: form.name },
      occurredAt: submission.created_at,
    });

    // Side effects (best-effort, don't fail the request)
    {
      const db = c.env.DB;
      const now = jstNow();

      // Resolve reward template per-campaign.
      //
      // Priority:
      //   1. body.trackedLinkId (= ?ref= from /r/:ref → LIFF → form). This lets
      //      X Harness campaign settings drive the reward, even for friends who
      //      were originally added via a different campaign.
      //   2. Fallback to friends.first_tracked_link_id (first-touch attribution)
      //      so existing tracked links without ref pass-through still work.
      //
      // This OVERRIDES form.on_submit_message_*.
      //
      // Note: anti-replay (preventing the same friend from claiming the same
      // reward twice via URL tampering) is intentionally NOT enforced. The
      // product is opt-in oriented and the engagement gate handles real
      // anti-fraud upstream.
      let rewardTemplate: import('@line-crm/db').MessageTemplate | null = null;
      {
        const { getFriendById, getTrackedLinkById, getMessageTemplateById } = await import('@line-crm/db');
        const { resolveRewardTemplate } = await import('../services/reward-resolver.js');
        rewardTemplate = await resolveRewardTemplate(
          db,
          {
            friendId,
            requestedTrackedLinkId: body.trackedLinkId ?? null,
          },
          { getFriendById, getTrackedLinkById, getMessageTemplateById },
        );
      }

      const sideEffects: Promise<unknown>[] = [];

      // Save response data to friend's metadata
      if (form.save_to_metadata) {
        sideEffects.push(
          (async () => {
            const friend = await getFriendById(db, friendId!);
            if (!friend) return;
            const existing = JSON.parse(friend.metadata || '{}') as Record<string, unknown>;
            const merged = { ...existing, ...submissionData };
            await db
              .prepare(`UPDATE friends SET metadata = ?, updated_at = ? WHERE id = ?`)
              .bind(JSON.stringify(merged), now, friendId)
              .run();
          })(),
        );
      }

      // Add tag — guarded attach so a tag_added-triggered scenario fires on
      // first-time submit (and never re-fires on duplicate submits).
      if (form.on_submit_tag_id) {
        sideEffects.push(attachTagAndFireSideEffects(db, friendId, form.on_submit_tag_id, {
          defaultAccessToken: c.env.LINE_CHANNEL_ACCESS_TOKEN,
          workerUrl: c.env.WORKER_URL,
        }));
      }

      // Enroll in scenario
      if (form.on_submit_scenario_id) {
        sideEffects.push(enrollFriendInScenario(db, friendId, form.on_submit_scenario_id));
      }

      // If webhook returned a join_url (e.g. Meet Harness), send a Flex button to the user
      if (webhookData?.join_url) {
        sideEffects.push(
          (async () => {
            const friend = await getFriendById(db, friendId!);
            if (!friend?.line_user_id) return;
            const accessToken = await resolveFriendAccessToken(
              db,
              friend,
              c.env.LINE_CHANNEL_ACCESS_TOKEN,
            );
            const joinUrl = String(webhookData!.join_url);
            const meetFlex = {
              type: 'bubble',
              header: {
                type: 'box', layout: 'vertical',
                contents: [
                  { type: 'text', text: 'ヒアリングの準備ができました', size: 'md', weight: 'bold', color: '#1e293b' },
                ],
                paddingAll: '20px', backgroundColor: '#f0f9ff',
              },
              body: {
                type: 'box', layout: 'vertical',
                contents: [
                  { type: 'text', text: 'アンケートありがとうございます。続けて短いヒアリングにご協力ください。', size: 'sm', color: '#475569', wrap: true },
                ],
                paddingAll: '20px',
              },
              footer: {
                type: 'box', layout: 'vertical',
                contents: [
                  {
                    type: 'button', style: 'primary', color: '#4CAF50',
                    action: { type: 'uri', label: 'ヒアリングを始める', uri: joinUrl },
                  },
                ],
                paddingAll: '16px',
              },
            };
            await pushViaHarnessProxy(
              new URL(c.req.url).origin,
              accessToken,
              friend.line_user_id,
              [{ type: 'flex', altText: 'ヒアリングの準備ができました', contents: meetFlex }],
              crypto.randomUUID(),
              (request) => dispatchLineProxyLocally(request, c.env, optionalExecutionCtx(c)),
            );
          })(),
        );
      }

      // Send confirmation message with submitted data back to user
      sideEffects.push(
        (async () => {
          console.log('Form reply: starting for friendId', friendId);
          const friend = await getFriendById(db, friendId!);
          if (!friend?.line_user_id) { console.log('Form reply: no line_user_id'); return; }
          console.log('Form reply: sending to', friend.line_user_id);
          const accessToken = await resolveFriendAccessToken(
            db,
            friend,
            c.env.LINE_CHANNEL_ACCESS_TOKEN,
          );
          const { buildMessage, expandVariables } = await import('../services/step-delivery.js');
          const apiOrigin = new URL(c.req.url).origin;
          const { resolveMetadata } = await import('../services/step-delivery.js');
          const resolvedMeta = await resolveMetadata(c.env.DB, { user_id: (friend as unknown as Record<string, string | null>).user_id, metadata: (friend as unknown as Record<string, string | null>).metadata });
          const friendData = {
            id: friend.id,
            display_name: friend.display_name,
            user_id: (friend as unknown as Record<string, string | null>).user_id,
            ref_code: (friend as unknown as Record<string, string | null>).ref_code,
            metadata: resolvedMeta,
          };

          // Build diagnostic result Flex card showing their answers
          const entries = Object.entries(submissionData as Record<string, unknown>);
          const answerRows = entries.map(([key, value]) => {
            const field = form.fields ? (JSON.parse(form.fields) as Array<{ name: string; label: string }>).find((f: { name: string }) => f.name === key) : null;
            const label = field?.label || key;
            const val = Array.isArray(value) ? value.join(', ') : (value !== null && value !== undefined && value !== '') ? String(value) : '-';
            return {
              type: 'box' as const, layout: 'vertical' as const, margin: 'md' as const,
              contents: [
                { type: 'text' as const, text: label, size: 'xxs' as const, color: '#64748b' },
                { type: 'text' as const, text: val, size: 'sm' as const, color: '#1e293b', weight: 'bold' as const, wrap: true },
              ],
            };
          });

          const resultFlex = {
            type: 'bubble', size: 'giga',
            header: {
              type: 'box', layout: 'vertical',
              contents: [
                { type: 'text', text: '診断結果', size: 'lg', weight: 'bold', color: '#1e293b' },
                { type: 'text', text: `${friend.display_name || ''}さんの回答`, size: 'xs', color: '#64748b', margin: 'sm' },
              ],
              paddingAll: '20px', backgroundColor: '#f0fdf4',
            },
            body: {
              type: 'box', layout: 'vertical',
              contents: [
                ...answerRows,
                { type: 'separator', margin: 'lg' },
                { type: 'text', text: '他社サービスでは、フォームの回答内容に合わせたリアルタイム返信はできません。L Harnessだからこそ可能な体験です。', size: 'xs', color: '#06C755', weight: 'bold', wrap: true, margin: 'lg' },
              ],
              paddingAll: '20px',
            },
          };

          const messages: ReturnType<typeof buildMessage>[] = [];

          const { buildRewardMessage } = await import('../services/reward-message.js');
          const rewardFromTrackedLink = buildRewardMessage(rewardTemplate, friend.display_name);

          if (rewardFromTrackedLink) {
            // Tracked-link reward template overrides everything (per-campaign reward)
            messages.push(rewardFromTrackedLink as ReturnType<typeof buildMessage>);
          } else if (form.on_submit_message_type && form.on_submit_message_content) {
            // Custom form message replaces default diagnostic result
            const expanded = expandVariables(form.on_submit_message_content, friendData, apiOrigin, form.on_submit_message_type);
            // 1:1 push → /t リンクに f=<friendId> を焼き込み (LIFF 識別ホップ回避)
            const { appendFriendToTrackedLinks } = await import('../services/auto-track.js');
            const decorated = await appendFriendToTrackedLinks(db, expanded, apiOrigin, friend.id);
            messages.push(buildMessage(form.on_submit_message_type, decorated));
          } else {
            // Default: send diagnostic result Flex
            messages.push(buildMessage('flex', JSON.stringify(resultFlex)));
          }

          // プロキシが LINE 送信と messages_log 記録を一体で行う。
          await pushViaHarnessProxy(
            new URL(c.req.url).origin,
            accessToken,
            friend.line_user_id,
            messages,
            crypto.randomUUID(),
            (request) => dispatchLineProxyLocally(request, c.env, optionalExecutionCtx(c)),
          );
        })(),
      );

      if (sideEffects.length > 0) {
        const results = await Promise.allSettled(sideEffects);
        for (const r of results) {
          if (r.status === 'rejected') console.error('Form side-effect failed:', r.reason);
        }
      }
    }

    return c.json({ success: true, data: serializeSubmission(submission) }, 201);
  } catch (err) {
    console.error('POST /api/forms/:id/submit error:', err);
    return c.json({ success: false, error: 'Internal server error' }, 500);
  }
});

async function callFormWebhook(
  form: DbForm,
  submissionData: Record<string, unknown>,
): Promise<{ passed: boolean; data: unknown }> {
  if (!form.on_submit_webhook_url) return { passed: true, data: null };

  try {
    // Replace {field_name} placeholders in URL with submitted values
    let url = form.on_submit_webhook_url;
    for (const [key, value] of Object.entries(submissionData)) {
      url = url.replace(`{${key}}`, encodeURIComponent(String(value ?? '')));
    }

    // Parse headers
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (form.on_submit_webhook_headers) {
      try {
        const parsed = JSON.parse(form.on_submit_webhook_headers) as Record<string, string>;
        Object.assign(headers, parsed);
      } catch { /* ignore invalid headers */ }
    }

    // Determine method: GET if URL has {placeholders} replaced, POST otherwise
    const isGet = form.on_submit_webhook_url.includes('{');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(url, {
      method: isGet ? 'GET' : 'POST',
      headers,
      signal: controller.signal,
      ...(isGet ? {} : { body: JSON.stringify(submissionData) }),
    });
    clearTimeout(timeout);

    if (!res.ok) {
      return { passed: false, data: { error: `HTTP ${res.status}` } };
    }

    const data = await res.json() as Record<string, unknown>;

    // Check for eligibility — support both { eligible: bool } and { success: bool, data: { eligible: bool } }
    const eligible = data.eligible ?? (data.data as Record<string, unknown> | undefined)?.eligible ?? data.success;
    return { passed: Boolean(eligible), data };
  } catch (err) {
    console.error('Form webhook error:', err);
    return { passed: false, data: { error: String(err) } };
  }
}

export { forms };
