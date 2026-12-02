/**
 * Conditional display of form fields (`showIf`).
 *
 * A field with `showIf: { field: 'topic', in: ['AI活用'] }` is shown only when
 * the answer to the field named `topic` matches one of the `in` values.
 *
 * Answers are normalized by the referenced field's type before matching, so
 * the LIFF client, the partial save and the submit API agree:
 *   - checkbox: the answer must be an array; each element is stringified and
 *     trimmed, empty elements are dropped. Any remaining value in `in` matches.
 *   - any other type: the answer must be a string; it is trimmed.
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
 *     the form, or a self-reference / dependency cycle.
 *   - `x_username` (the X ID of the two-page X-Link form) is always shown: its
 *     own `showIf` is ignored, and a `showIf` that refers to it is ignored
 *     (the dependent field is shown).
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

/** Field that conditional display never hides nor branches on. */
export const ALWAYS_VISIBLE_FIELD_NAME = 'x_username';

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

/** A `showIf` key that is present (null counts as absent). */
function hasShowIfKey(field: unknown): boolean {
  const showIf = asObject(field)?.showIf;
  return showIf !== undefined && showIf !== null;
}

/**
 * Normalizes an answer for condition matching, by the answered field's type.
 * Returns null for "unanswered" (missing, wrong shape, '' or []).
 */
export function normalizeAnswer(type: unknown, value: unknown): string | string[] | null {
  if (type === 'checkbox') {
    if (!Array.isArray(value)) return null;
    const values = value
      .filter((v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .map((v) => String(v).trim())
      .filter((v) => v !== '');
    return values.length > 0 ? values : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function answerMatches(answer: string | string[] | null, values: readonly string[]): boolean {
  const accepted = values.map((v) => v.trim());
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
    let condition = parseShowIf(asObject(fields[i])?.showIf);
    if (
      fieldName(fields[i]) === ALWAYS_VISIBLE_FIELD_NAME ||
      condition?.field === ALWAYS_VISIBLE_FIELD_NAME
    ) {
      condition = null;
    }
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
    const raw = Object.prototype.hasOwnProperty.call(answers, condition.field)
      ? answers[condition.field]
      : undefined;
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

/** True when at least one field carries a `showIf` (even a malformed one; null counts as none). */
export function formHasConditions(fields: readonly unknown[]): boolean {
  return fields.some(hasShowIfKey);
}

/**
 * Save-time check for forms that use `showIf` (POST / PUT /api/forms).
 * Returns an error message, or null when the fields are acceptable.
 * Fields without any `showIf` are not checked, so existing forms keep working.
 */
export function validateFieldConditions(fields: unknown): string | null {
  if (!Array.isArray(fields) || !formHasConditions(fields)) return null;

  const names = new Set<string>();
  for (const field of fields) {
    const name = fieldName(field);
    if (name === null) continue;
    if (names.has(name)) {
      return `fields: duplicate field name "${name}" (names must be unique when showIf is used)`;
    }
    names.add(name);
  }

  const parentOf = new Map<string, string>();
  for (const field of fields) {
    if (!hasShowIfKey(field)) continue;
    const label = fieldName(field) ?? '(unnamed)';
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
    const name = fieldName(field);
    // Conditions on / to x_username are ignored at evaluation, so they cannot form a cycle.
    if (
      name !== null &&
      name !== ALWAYS_VISIBLE_FIELD_NAME &&
      condition.field !== ALWAYS_VISIBLE_FIELD_NAME
    ) {
      parentOf.set(name, condition.field);
    }
  }

  for (const start of parentOf.keys()) {
    const seen = new Set<string>([start]);
    let node = parentOf.get(start);
    while (node !== undefined) {
      if (node === start) return `fields: showIf conditions form a cycle at "${start}"`;
      if (seen.has(node)) break; // a cycle not through start; reported from its own member
      seen.add(node);
      node = parentOf.get(node);
    }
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
 * Builds the wrapper element for one rendered form field. The LIFF form
 * toggles `hidden` on it by `data-field-name` whenever an answer changes.
 */
export function wrapFormFieldHtml(name: string, innerHtml: string, hidden: boolean): string {
  return `
    <div class="form-field" data-field-name="${escapeAttr(name)}"${hidden ? ' hidden' : ''}>
      ${innerHtml}
    </div>
  `;
}
