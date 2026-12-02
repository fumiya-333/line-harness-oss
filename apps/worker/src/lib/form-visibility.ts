/**
 * Conditional display of form fields (`showIf`).
 *
 * A field with `showIf: { field: 'topic', in: ['AI活用'] }` is shown only when
 * the answer to the field named `topic` matches one of the `in` values:
 *   - string answer (radio / select / text ...): it must be one of `in`
 *   - array answer (checkbox): at least one checked value must be in `in`
 *
 * Rules:
 *   - A field without `showIf` is always shown.
 *   - If the referenced field is hidden, the dependent field is hidden too
 *     (the condition chains).
 *   - A broken definition fails open (the field is shown): `showIf` that is
 *     not `{ field: string; in: string[] }`, a `field` that does not exist in
 *     the form, or a self-reference / dependency cycle.
 *
 * This module is pure (no DOM) so the LIFF client and the submit API evaluate
 * exactly the same rule.
 */

export interface FormFieldShowIf {
  field: string;
  in: string[];
}

/** The minimum shape this module reads from a form field definition. */
export interface VisibilityField {
  name?: unknown;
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

/** Returns the condition, or null when there is none or it is malformed. */
export function parseShowIf(showIf: unknown): FormFieldShowIf | null {
  if (showIf === null || typeof showIf !== 'object' || Array.isArray(showIf)) return null;
  const { field, in: values } = showIf as { field?: unknown; in?: unknown };
  if (typeof field !== 'string' || field === '') return null;
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) return null;
  return { field, in: values as string[] };
}

function answerMatches(answer: unknown, values: readonly string[]): boolean {
  if (typeof answer === 'string') return values.includes(answer);
  if (Array.isArray(answer)) {
    return answer.some((v) => typeof v === 'string' && values.includes(v));
  }
  return false;
}

function fieldName(field: unknown): string | null {
  if (field === null || typeof field !== 'object') return null;
  const name = (field as VisibilityField).name;
  return typeof name === 'string' ? name : null;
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
    const field = fields[i];
    const condition =
      field !== null && typeof field === 'object'
        ? parseShowIf((field as VisibilityField).showIf)
        : null;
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

  const memo = new Array<boolean | undefined>(count);
  const isVisible = (i: number): boolean => {
    const cached = memo[i];
    if (cached !== undefined) return cached;
    const condition = conditions[i];
    let result: boolean;
    if (!condition || inCycle[i]) {
      result = true;
    } else {
      const parent = parents[i];
      // Recursion terminates: following parents never revisits a node, since
      // cycle members are base cases above.
      result =
        isVisible(parent) &&
        answerMatches(
          Object.prototype.hasOwnProperty.call(answers, condition.field)
            ? answers[condition.field]
            : undefined,
          condition.in,
        );
    }
    memo[i] = result;
    return result;
  };

  const visible = fields.map((_, i) => isVisible(i));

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

/** True when at least one field carries a `showIf` key (even a malformed one). */
export function formHasConditions(fields: readonly unknown[]): boolean {
  return fields.some(
    (field) =>
      field !== null &&
      typeof field === 'object' &&
      (field as VisibilityField).showIf !== undefined,
  );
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
