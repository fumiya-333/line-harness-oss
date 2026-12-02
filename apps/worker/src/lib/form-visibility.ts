/**
 * Conditional display of form fields (`showIf`).
 *
 * A field with `showIf: { field: 'topic', in: ['AI活用'] }` is shown only when
 * the answer to the field named `topic` matches one of the `in` values.
 *
 * Scope: `showIf` takes effect only on a plain one-page LIFF form. Whether it
 * does is decided by the SERVER at run time from the form's current state
 * (`conditionsEnabled()`): the fields have a `showIf`, there is no submit
 * webhook, and no webinar CTA links to the form. The public form GET returns
 * that decision as `showIfEnabled`, and the LIFF client only follows the flag.
 * When it is false, `showIf` is ignored completely (every field is shown,
 * nothing is dropped, required works as before). Save-time checks that refuse
 * these combinations are only an early warning; the run-time decision rules.
 *
 * Answers are normalized by the referenced field's type before matching:
 *   - checkbox: the answer must be an array; each element is stringified and
 *     trimmed, blank elements are dropped. Any remaining value in `in` matches.
 *   - any other type: the answer must be a string; it is trimmed.
 *   - line breaks are unified (CRLF / CR → LF) in answers, `in` and options,
 *     because HTML turns a CR in an attribute value into LF.
 *   - an answer of the wrong shape, a missing key, '' (after trimming) and []
 *     are all "unanswered". Unanswered matches only when `in` contains ''.
 *   - `in` values are trimmed the same way.
 *
 * Rules:
 *   - A field without `showIf` is always shown.
 *   - If the referenced field is hidden, the dependent field is hidden too
 *     (the condition chains).
 *   - A broken definition fails open (the field is shown): `showIf` that is
 *     not `{ field: string; in: string[] }`, a `field` that does not exist in
 *     the form, or a self-reference / dependency cycle. (The API refuses to
 *     save these; this only matters for definitions written some other way.)
 *
 * This module is pure (no DOM) so the LIFF client and the API evaluate exactly
 * the same rule.
 */

export interface FormFieldShowIf {
  field: string;
  in: string[];
}

/** The minimum shape this module reads from a form field definition. */
export interface VisibilityField {
  name?: unknown;
  type?: unknown;
  showIf?: unknown;
  options?: unknown;
}

export interface FormVisibility {
  /** `visible[i]` is whether `fields[i]` is shown. */
  visible: boolean[];
  /**
   * Field names that are hidden. A name is listed only when every field with
   * that name is hidden, so callers can safely drop the answer for it.
   */
  hiddenNames: Set<string>;
}

/**
 * Field names refused on forms that use showIf:
 * - __proto__ / constructor / prototype collide with object prototype keys,
 *   so a plain object and a JSON payload can disagree on them.
 * - _skipWebhook / _webhookVerified are deleted from every submission after
 *   the required check (old webhook control flags), and _webhookResult is
 *   overwritten when a webhook rejects; an answer under these names would be
 *   accepted on screen but never stored.
 */
export const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '_skipWebhook',
  '_webhookVerified',
  '_webhookResult',
]);

/**
 * `code` of the 400 that POST /api/forms/:id/partial returns when the form
 * does not take partial saves (not, or no longer, a two-page X-Link form).
 * The two-page LIFF page stays on page 1 and asks to reopen the form only for
 * this code; any other failure moves on to page 2 as before.
 */
export const PARTIAL_NOT_AVAILABLE_CODE = 'PARTIAL_NOT_AVAILABLE';

/** Returns the condition, or null when there is none or it is malformed. */
export function parseShowIf(showIf: unknown): FormFieldShowIf | null {
  if (showIf === null || typeof showIf !== 'object' || Array.isArray(showIf)) return null;
  const { field, in: values } = showIf as { field?: unknown; in?: unknown };
  if (typeof field !== 'string' || field === '') return null;
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) return null;
  return { field, in: values as string[] };
}

function asObject(field: unknown): VisibilityField | null {
  return field !== null && typeof field === 'object' ? (field as VisibilityField) : null;
}

function fieldName(field: unknown): string | null {
  const name = asObject(field)?.name;
  return typeof name === 'string' ? name : null;
}

function hasOwn(answers: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(answers, key);
}

/** A `showIf` key that is present (null counts as absent). */
function hasShowIfKey(field: unknown): boolean {
  const showIf = asObject(field)?.showIf;
  return showIf !== undefined && showIf !== null;
}

/** True when at least one field carries a `showIf` (even a malformed one; null counts as none). */
export function formHasConditions(fields: readonly unknown[]): boolean {
  return fields.some(hasShowIfKey);
}

/** formHasConditions on a stored `forms.fields` JSON string (invalid JSON → false). */
export function storedFieldsHaveConditions(fieldsJson: string | null | undefined): boolean {
  try {
    const fields: unknown = JSON.parse(fieldsJson || '[]');
    return Array.isArray(fields) && formHasConditions(fields);
  } catch {
    return false;
  }
}

/**
 * Whether `showIf` takes effect on this form, from the form's state right
 * now: it has at least one `showIf`, no submit webhook and no webinar CTA.
 * When false, the form behaves exactly as a form without `showIf`.
 * Only the server calls this; the LIFF client reads the result as a flag.
 */
export function conditionsEnabled(
  fields: readonly unknown[],
  state: { hasSubmitWebhook: boolean; usedByWebinar: boolean },
): boolean {
  return (
    !state.hasSubmitWebhook &&
    !state.usedByWebinar &&
    formHasConditions(fields) &&
    // The whole definition must pass the same strict check as a save
    // (definitions saved by an older worker or written to the DB directly
    // may not): otherwise showIf stays off and the form behaves as 9c089f1.
    fieldDefinitionError(fields) === null
  );
}

/** String field names used by more than one field (each listed once). */
export function duplicateFieldNames(fields: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const field of fields) {
    const name = fieldName(field);
    if (name === null) continue;
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates];
}

/**
 * JSON with object keys sorted at every level, so the same definition always
 * serializes the same way (used for the form version hash).
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Unifies line breaks (CRLF / CR → LF), as HTML does for attribute values. */
export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

/**
 * Normalizes an answer by the answered field's type.
 * Returns null for "unanswered" (missing, wrong shape, blank or []).
 */
export function normalizeAnswer(type: unknown, value: unknown): string | string[] | null {
  if (type === 'checkbox') {
    if (!Array.isArray(value)) return null;
    const values = value
      .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .map((v) => normalizeNewlines(String(v)).trim())
      .filter((v) => v !== '');
    return values.length > 0 ? values : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = normalizeNewlines(value).trim();
  return trimmed === '' ? null : trimmed;
}

function answerMatches(answer: string | string[] | null, values: readonly string[]): boolean {
  const accepted = values.map((v) => normalizeNewlines(v).trim());
  if (answer === null) return accepted.includes('');
  if (Array.isArray(answer)) return answer.some((v) => accepted.includes(v));
  return accepted.includes(answer);
}

export function evaluateFormVisibility(
  fields: readonly unknown[],
  answers: Record<string, unknown>,
): FormVisibility {
  const count = fields.length;

  // Each field depends on at most one other field (its showIf target).
  // A field's parent is the first field with the referenced name.
  const firstIndexByName = new Map<string, number>();
  fields.forEach((field, i) => {
    const name = fieldName(field);
    if (name !== null && !firstIndexByName.has(name)) firstIndexByName.set(name, i);
  });

  const conditions: Array<FormFieldShowIf | null> = [];
  const parents: number[] = [];
  for (let i = 0; i < count; i++) {
    // A field without a string name cannot be told apart on screen or in the
    // answers, so it is never conditional (always shown).
    const condition = fieldName(fields[i]) === null ? null : parseShowIf(asObject(fields[i])?.showIf);
    const parent = condition ? firstIndexByName.get(condition.field) : undefined;
    // Missing target field → treat as unconditional (fail open).
    conditions.push(parent === undefined ? null : condition);
    parents.push(parent === undefined ? -1 : parent);
  }

  // Fields on a dependency cycle (including self-reference) fail open.
  // The graph has out-degree <= 1, so following parents from any node either
  // ends at an unconditional field or loops back into a cycle.
  const inCycle = new Array<boolean>(count).fill(false);
  const settled = new Array<boolean>(count).fill(false);
  for (let start = 0; start < count; start++) {
    if (settled[start]) continue;
    const path: number[] = [];
    const posInPath = new Map<number, number>();
    let node = start;
    while (node !== -1 && !settled[node] && !posInPath.has(node)) {
      posInPath.set(node, path.length);
      path.push(node);
      node = parents[node];
    }
    if (node !== -1 && posInPath.has(node)) {
      for (let k = posInPath.get(node)!; k < path.length; k++) inCycle[path[k]] = true;
    }
    for (const n of path) settled[n] = true;
  }

  // Iterative evaluation (no recursion, so long chains cannot overflow the
  // stack): walk up the parents until a known or unconditional field, then
  // resolve the walked path from the top down.
  const isBase = (i: number) => conditions[i] === null || inCycle[i];
  const matchesOwnCondition = (i: number): boolean => {
    const condition = conditions[i]!;
    const parentField = asObject(fields[parents[i]]);
    const raw = hasOwn(answers, condition.field) ? answers[condition.field] : undefined;
    return answerMatches(normalizeAnswer(parentField?.type, raw), condition.in);
  };
  const memo = new Array<boolean | undefined>(count);
  for (let i = 0; i < count; i++) {
    if (memo[i] !== undefined) continue;
    const pending: number[] = [];
    let node = i;
    while (memo[node] === undefined && !isBase(node)) {
      pending.push(node);
      node = parents[node];
    }
    if (memo[node] === undefined) memo[node] = true; // base case
    while (pending.length > 0) {
      const n = pending.pop()!;
      memo[n] = memo[parents[n]]! && matchesOwnCondition(n);
    }
  }
  const visible = memo.map((v) => v !== false);

  const visibleNames = new Set<string>();
  const hiddenNames = new Set<string>();
  fields.forEach((field, i) => {
    const name = fieldName(field);
    if (name === null) return;
    if (visible[i]) visibleNames.add(name);
    else hiddenNames.add(name);
  });
  for (const name of visibleNames) hiddenNames.delete(name);

  return { visible, hiddenNames };
}

/**
 * Submit-time shape check for forms where showIf is enabled. Every answer
 * sent for a defined field must match its type: checkbox → array of strings,
 * any other type → string. Unknown extra keys are not checked.
 * Returns an error message, or null when every shape is acceptable.
 */
export function validateAnswerShapes(
  fields: readonly unknown[],
  answers: Record<string, unknown>,
): string | null {
  for (const field of fields) {
    const name = fieldName(field);
    if (name === null || !hasOwn(answers, name)) continue;
    const value = answers[name];
    if (asObject(field)!.type === 'checkbox') {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
        return `${name}: expected an array of strings`;
      }
    } else if (typeof value !== 'string') {
      return `${name}: expected a string`;
    }
  }
  return null;
}

/**
 * Save-time check for POST / PUT /api/forms, on the form's state after the
 * write. Returns an error message, or null when acceptable.
 * Fields without any `showIf` are not checked, so existing forms keep working.
 */
// Control characters other than LF (U+000A). HTML rewrites CR, so options and
// `in` values may only use LF line breaks on forms that use showIf.
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_LF = /[\u0000-\u0009\u000B-\u001F\u007F]/;

/**
 * Submit-time option check for forms where showIf is enabled (run after
 * validateAnswerShapes). A non-empty radio / select answer and every checkbox
 * element must be one of the field's options (line breaks unified). ''
 * (radio / select unanswered) and [] are allowed as before.
 * Returns an error message, or null when every answer is an option.
 */
export function validateAnswerOptions(
  fields: readonly unknown[],
  answers: Record<string, unknown>,
): string | null {
  for (const field of fields) {
    const name = fieldName(field);
    if (name === null || !hasOwn(answers, name)) continue;
    const def = asObject(field)!;
    if (def.type !== 'radio' && def.type !== 'select' && def.type !== 'checkbox') continue;
    const options = new Set(
      (Array.isArray(def.options) ? def.options : [])
        .filter((o): o is string => typeof o === 'string')
        .map(normalizeNewlines),
    );
    const value = answers[name];
    const chosen = def.type === 'checkbox'
      ? (Array.isArray(value) ? value : [])
      : (value === '' ? [] : [value]);
    for (const v of chosen) {
      if (typeof v !== 'string' || !options.has(normalizeNewlines(v))) {
        return `${name}: ${JSON.stringify(v)} is not one of the options`;
      }
    }
  }
  return null;
}

export function validateFieldConditions(
  fields: unknown,
  options: { hasSubmitWebhook: boolean },
): string | null {
  if (!Array.isArray(fields) || !formHasConditions(fields)) return null;
  if (options.hasSubmitWebhook) {
    return 'fields: showIf cannot be used on a form with a submit webhook (onSubmitWebhookUrl)';
  }
  return fieldDefinitionError(fields);
}

/**
 * The field types the LIFF form can render as an input a person can answer.
 * Must equal `FormField['type']` in packages/sdk/src/types.ts (the worker
 * cannot import the SDK; form-visibility.test.ts reads that file and fails
 * if the two lists differ).
 */
export const FORM_FIELD_TYPES = [
  'text', 'email', 'tel', 'number', 'textarea', 'select', 'radio', 'checkbox', 'date',
] as const;
export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];
const FORM_FIELD_TYPE_SET: ReadonlySet<unknown> = new Set<unknown>(FORM_FIELD_TYPES);

/** Choice types (a subset of FORM_FIELD_TYPES) that need options. */
const CHOICE_TYPES: ReadonlySet<unknown> = new Set<FormFieldType>(['radio', 'select', 'checkbox']);

/**
 * The single strict check of a definition that uses showIf. The save-time
 * validation (400) and the run-time decision (conditionsEnabled) both use it,
 * so showIf only ever takes effect on a definition that could have been
 * saved through the API today. Returns the first problem, or null.
 * Messages name fields only (never answers, option texts or secrets), so
 * they can be logged.
 */
export function fieldDefinitionError(fields: readonly unknown[]): string | null {
  const names = new Set<string>();
  for (const [index, field] of fields.entries()) {
    const def = asObject(field);
    const name = fieldName(field);
    if (def === null || name === null || name === '') {
      return `fields: field #${index + 1} has no name (every field needs a non-empty string name when showIf is used)`;
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001F\u007F]/.test(name)) {
      return `fields: field name ${JSON.stringify(name)} contains a control character (HTML rewrites them, so the field could not be found on screen)`;
    }
    if (RESERVED_FIELD_NAMES.has(name)) {
      return `fields: field name "${name}" is reserved and cannot be used when showIf is used`;
    }
    if (names.has(name)) {
      return `fields: duplicate field name "${name}" (names must be unique when showIf is used)`;
    }
    names.add(name);
    if (!FORM_FIELD_TYPE_SET.has(def.type)) {
      return `fields: "${name}" has an unsupported type (one of ${FORM_FIELD_TYPES.join(', ')} is required when showIf is used)`;
    }
    if (name === 'x_username' && def.type !== 'text') {
      return 'fields: "x_username" must be of type "text" (the LIFF form always renders it as a text input)';
    }
    const fieldOptions = def.options;
    if (CHOICE_TYPES.has(def.type)) {
      if (
        !Array.isArray(fieldOptions) ||
        fieldOptions.length === 0 ||
        !fieldOptions.every((o) => typeof o === 'string' && o.trim() !== '')
      ) {
        return `fields: "${name}" needs at least one option, all non-blank strings (blank answers count as unanswered when showIf is used)`;
      }
    }
    if (
      Array.isArray(fieldOptions) &&
      fieldOptions.some((o) => typeof o === 'string' && o.trim() === '')
    ) {
      return `fields: "${name}" has a blank option (blank answers count as unanswered when showIf is used)`;
    }
    if (
      Array.isArray(fieldOptions) &&
      fieldOptions.some((o) => typeof o === 'string' && CONTROL_EXCEPT_LF.test(o))
    ) {
      return `fields: an option of "${name}" contains a control character (only LF line breaks are allowed)`;
    }
  }

  const parentOf = new Map<string, string>();
  for (const field of fields) {
    if (!hasShowIfKey(field)) continue;
    const label = fieldName(field)!;
    const condition = parseShowIf(asObject(field)!.showIf);
    if (!condition) {
      return `fields: invalid showIf on "${label}" (expected { field: string, in: string[] })`;
    }
    if (!names.has(condition.field)) {
      return `fields: showIf on "${label}" refers to unknown field "${condition.field}"`;
    }
    if (condition.field === label) {
      return `fields: showIf on "${label}" refers to itself`;
    }
    if (condition.in.some((v) => CONTROL_EXCEPT_LF.test(v))) {
      return `fields: a showIf.in value on "${label}" contains a control character (only LF line breaks are allowed)`;
    }
    parentOf.set(label, condition.field);
  }

  // Linear cycle check: every name is walked at most once overall.
  // 1 = on the path being walked, 2 = known to reach no cycle.
  const state = new Map<string, 1 | 2>();
  for (const start of parentOf.keys()) {
    if (state.has(start)) continue;
    const path: string[] = [];
    let node: string | undefined = start;
    while (node !== undefined && !state.has(node)) {
      state.set(node, 1);
      path.push(node);
      node = parentOf.get(node);
    }
    if (node !== undefined && state.get(node) === 1) {
      return `fields: showIf conditions form a cycle at "${node}"`;
    }
    for (const n of path) state.set(n, 2);
  }
  return null;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Extra attributes for one field's wrapper element (`<div class="form-field"…>`)
 * on a screen where showIf takes effect. The LIFF form toggles `hidden` on it
 * by `data-field-name` whenever an answer changes. A field without a string
 * name gets no attributes: it can neither be hidden nor be referred to.
 */
export function formFieldWrapperAttrs(name: unknown, hidden: boolean): string {
  if (typeof name !== 'string') return '';
  return ` data-field-name="${escapeAttr(name)}"${hidden ? ' hidden' : ''}`;
}
