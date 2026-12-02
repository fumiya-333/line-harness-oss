import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalJson,
  conditionsEnabled,
  duplicateFieldNames,
  evaluateFormVisibility,
  FORM_FIELD_TYPES,
  fieldDefinitionError,
  formHasConditions,
  normalizeAnswer,
  normalizeNewlines,
  parseShowIf,
  storedFieldsHaveConditions,
  validateAnswerOptions,
  validateAnswerShapes,
  validateFieldConditions,
  formFieldWrapperAttrs,
} from './form-visibility.js';

const consultationFields = [
  { name: 'topic', label: '相談テーマ', type: 'radio', options: ['AI活用', 'プログラミング'] },
  { name: 'ai_tools', label: 'AIツール', type: 'text', showIf: { field: 'topic', in: ['AI活用'] } },
  {
    name: 'language',
    label: '言語',
    type: 'select',
    options: ['Python', 'JavaScript'],
    showIf: { field: 'topic', in: ['プログラミング'] },
  },
];

describe('parseShowIf', () => {
  test('accepts { field: string; in: string[] }', () => {
    expect(parseShowIf({ field: 'topic', in: ['a', 'b'] })).toEqual({ field: 'topic', in: ['a', 'b'] });
    expect(parseShowIf({ field: 'topic', in: [] })).toEqual({ field: 'topic', in: [] });
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['string', 'topic'],
    ['array', ['topic']],
    ['field not a string', { field: 1, in: ['a'] }],
    ['empty field', { field: '', in: ['a'] }],
    ['in missing', { field: 'topic' }],
    ['in not an array', { field: 'topic', in: 'a' }],
    ['in with non-strings', { field: 'topic', in: ['a', 1] }],
  ])('returns null for %s', (_label, value) => {
    expect(parseShowIf(value)).toBeNull();
  });
});

describe('evaluateFormVisibility', () => {
  test('string answers: shows only fields whose condition matches', () => {
    const ai = evaluateFormVisibility(consultationFields, { topic: 'AI活用' });
    expect(ai.visible).toEqual([true, true, false]);
    expect([...ai.hiddenNames]).toEqual(['language']);

    const prog = evaluateFormVisibility(consultationFields, { topic: 'プログラミング' });
    expect(prog.visible).toEqual([true, false, true]);
    expect([...prog.hiddenNames]).toEqual(['ai_tools']);
  });

  test('unanswered or non-string answers hide conditional fields', () => {
    for (const topic of [undefined, '', null, 1, { v: 'AI活用' }]) {
      const result = evaluateFormVisibility(consultationFields, { topic });
      expect(result.visible).toEqual([true, false, false]);
    }
    expect(evaluateFormVisibility(consultationFields, {}).visible).toEqual([true, false, false]);
  });

  test('checkbox answers: shown when any checked value is in `in`', () => {
    const fields = [
      { name: 'interests', type: 'checkbox', options: ['A', 'B', 'C'] },
      { name: 'detail', type: 'text', showIf: { field: 'interests', in: ['B'] } },
    ];
    expect(evaluateFormVisibility(fields, { interests: ['A', 'B'] }).visible).toEqual([true, true]);
    expect(evaluateFormVisibility(fields, { interests: ['A', 'C'] }).visible).toEqual([true, false]);
    expect(evaluateFormVisibility(fields, { interests: [] }).visible).toEqual([true, false]);
    expect(evaluateFormVisibility(fields, { interests: [1, null] }).visible).toEqual([true, false]);
  });

  test('chains: a field depending on a hidden field is hidden even if its own answer matches', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'level', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'], showIf: { field: 'topic', in: ['プログラミング'] } },
      { name: 'advanced', type: 'text', showIf: { field: 'level', in: ['上級'] } },
    ];
    // level is hidden (topic does not match), so advanced is hidden despite level=上級.
    expect(evaluateFormVisibility(fields, { topic: 'AI活用', level: '上級' }).visible)
      .toEqual([true, false, false]);
    expect(evaluateFormVisibility(fields, { topic: 'プログラミング', level: '上級' }).visible)
      .toEqual([true, true, true]);
    expect(evaluateFormVisibility(fields, { topic: 'プログラミング', level: '初級' }).visible)
      .toEqual([true, true, false]);
  });

  test('chains regardless of field order', () => {
    const fields = [
      { name: 'advanced', type: 'text', showIf: { field: 'level', in: ['上級'] } },
      { name: 'level', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'], showIf: { field: 'topic', in: ['プログラミング'] } },
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
    ];
    expect(evaluateFormVisibility(fields, { topic: 'AI活用', level: '上級' }).visible)
      .toEqual([false, false, true]);
  });

  test('malformed showIf fails open (field is shown)', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'a', type: 'text', showIf: { field: 1, in: ['x'] } },
      { name: 'b', type: 'text', showIf: { field: 'topic', in: 'AI活用' } },
      { name: 'c', type: 'text', showIf: 'topic' },
      { name: 'd', type: 'text', showIf: null },
    ];
    expect(evaluateFormVisibility(fields, { topic: 'other' }).visible).toEqual([true, true, true, true, true]);
  });

  test('showIf pointing at a field that does not exist fails open', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'a', type: 'text', showIf: { field: 'no_such_field', in: ['x'] } },
    ];
    const result = evaluateFormVisibility(fields, { no_such_field: 'y' });
    expect(result.visible).toEqual([true, true]);
    expect(result.hiddenNames.size).toBe(0);
  });

  test('self-reference and cycles terminate and fail open', () => {
    const self = [{ name: 'a', type: 'text', showIf: { field: 'a', in: ['x'] } }];
    expect(evaluateFormVisibility(self, {}).visible).toEqual([true]);

    const cycle = [
      { name: 'a', type: 'text', showIf: { field: 'b', in: ['x'] } },
      { name: 'b', type: 'text', showIf: { field: 'c', in: ['x'] } },
      { name: 'c', type: 'text', showIf: { field: 'a', in: ['x'] } },
      // Depends on a cycle member: the cycle member is shown, so this one is
      // evaluated normally.
      { name: 'd', type: 'text', showIf: { field: 'a', in: ['yes'] } },
    ];
    expect(evaluateFormVisibility(cycle, { a: 'yes' }).visible).toEqual([true, true, true, true]);
    expect(evaluateFormVisibility(cycle, { a: 'no' }).visible).toEqual([true, true, true, false]);
  });

  test('forms without showIf show everything', () => {
    const fields = [
      { name: 'name', type: 'text', required: true },
      { name: 'email', type: 'email' },
    ];
    const result = evaluateFormVisibility(fields, {});
    expect(result.visible).toEqual([true, true]);
    expect(result.hiddenNames.size).toBe(0);
    expect(formHasConditions(fields)).toBe(false);
    expect(formHasConditions(consultationFields)).toBe(true);
  });

  test('tolerates non-object entries and ignores prototype keys in answers', () => {
    const fields = [
      null,
      'junk',
      { name: 'constructor', type: 'text' },
      { name: 'x', type: 'text', showIf: { field: 'constructor', in: ['a'] } },
    ];
    expect(evaluateFormVisibility(fields, {}).visible).toEqual([true, true, true, false]);
  });

  test('a name is listed as hidden only when every field with that name is hidden', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'note', type: 'text', showIf: { field: 'topic', in: ['A'] } },
      { name: 'note', type: 'text', showIf: { field: 'topic', in: ['B'] } },
    ];
    const a = evaluateFormVisibility(fields, { topic: 'A' });
    expect(a.visible).toEqual([true, true, false]);
    expect(a.hiddenNames.has('note')).toBe(false);
    const c = evaluateFormVisibility(fields, { topic: 'C' });
    expect(c.hiddenNames.has('note')).toBe(true);
  });
});

describe('answer normalization (same rule for client and submit)', () => {
  test('normalizeAnswer: strings are trimmed, checkbox arrays are stringified and trimmed', () => {
    expect(normalizeAnswer('radio', '  AI活用 ')).toBe('AI活用');
    expect(normalizeAnswer('text', '   ')).toBeNull();
    expect(normalizeAnswer('select', '')).toBeNull();
    expect(normalizeAnswer('text', undefined)).toBeNull();
    expect(normalizeAnswer('checkbox', [' A ', 1, true, '', '  ', null, {}])).toEqual(['A', '1', 'true']);
    expect(normalizeAnswer('checkbox', [])).toBeNull();
    expect(normalizeAnswer('checkbox', ['', ' '])).toBeNull();
  });

  test('the answer shape follows the referenced field type; a wrong shape is unanswered', () => {
    expect(normalizeAnswer('radio', ['AI活用'])).toBeNull();
    expect(normalizeAnswer('checkbox', 'AI活用')).toBeNull();
    expect(normalizeAnswer('number', 5)).toBeNull();

    const radioParent = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'x', type: 'text', showIf: { field: 'topic', in: ['AI活用'] } },
    ];
    expect(evaluateFormVisibility(radioParent, { topic: ['AI活用'] }).visible).toEqual([true, false]);

    const checkboxParent = [
      { name: 'topics', type: 'checkbox' },
      { name: 'x', type: 'text', showIf: { field: 'topics', in: ['AI活用'] } },
    ];
    expect(evaluateFormVisibility(checkboxParent, { topics: 'AI活用' }).visible).toEqual([true, false]);
    expect(evaluateFormVisibility(checkboxParent, { topics: [' AI活用 '] }).visible).toEqual([true, true]);
  });

  test('surrounding whitespace in the answer and in `in` is ignored', () => {
    const fields = [
      { name: 'topic', type: 'text' },
      { name: 'x', type: 'text', showIf: { field: 'topic', in: [' AI '] } },
    ];
    expect(evaluateFormVisibility(fields, { topic: '  AI ' }).visible).toEqual([true, true]);
    expect(evaluateFormVisibility(fields, { topic: 'AI' }).visible).toEqual([true, true]);
  });

  test('in: [""] matches unanswered, whether missing, empty, blank or []', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'tags', type: 'checkbox' },
      { name: 'a', type: 'text', showIf: { field: 'topic', in: [''] } },
      { name: 'b', type: 'text', showIf: { field: 'tags', in: [''] } },
    ];
    for (const answers of [
      {},
      { topic: '', tags: [] },
      { topic: '  ', tags: [''] },
      { topic: ['x'], tags: 'x' }, // wrong shapes count as unanswered
    ]) {
      expect(evaluateFormVisibility(fields, answers).visible).toEqual([true, true, true, true]);
    }
    expect(evaluateFormVisibility(fields, { topic: 'x', tags: ['y'] }).visible)
      .toEqual([true, true, false, false]);
  });
});

describe('scope: showIf only on one-page forms (no webhook, no webinar CTA)', () => {
  test('conditionsEnabled is true only with showIf, no webhook and no webinar CTA', () => {
    const none = { hasSubmitWebhook: false, usedByWebinar: false };
    expect(conditionsEnabled(consultationFields, none)).toBe(true);
    expect(conditionsEnabled(consultationFields, { ...none, hasSubmitWebhook: true })).toBe(false);
    expect(conditionsEnabled(consultationFields, { ...none, usedByWebinar: true })).toBe(false);
    expect(conditionsEnabled([{ name: 'a', type: 'text' }], none)).toBe(false);
    expect(conditionsEnabled([{ name: 'a', type: 'text', showIf: null }], none)).toBe(false);
  });

  test('conditionsEnabled is false when two fields share a string name', () => {
    const none = { hasSubmitWebhook: false, usedByWebinar: false };
    const dup = [
      ...consultationFields,
      { name: 'ai_tools', label: '2つ目', type: 'text', showIf: { field: 'topic', in: ['プログラミング'] } },
    ];
    expect(conditionsEnabled(dup, none)).toBe(false);
    // A field without a string name also fails the single definition check.
    expect(conditionsEnabled([...consultationFields, { label: 'a' }], none)).toBe(false);
  });

  test('duplicateFieldNames lists each repeated string name once', () => {
    expect(duplicateFieldNames([{ name: 'a' }, { name: 'b' }, { name: 'a' }, { name: 'a' }, { name: 'b' }, { label: 'x' }]))
      .toEqual(['a', 'b']);
    expect(duplicateFieldNames(consultationFields)).toEqual([]);
  });

  test('canonicalJson sorts object keys at every level', () => {
    expect(canonicalJson([{ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } }]))
      .toBe('[{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}]');
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
  });

  test('x_username is an ordinary field: it follows showIf and can be branched on', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'x_username', type: 'text', showIf: { field: 'topic', in: ['プログラミング'] } },
      { name: 'note', type: 'text', showIf: { field: 'x_username', in: ['alice'] } },
    ];
    expect(evaluateFormVisibility(fields, { topic: 'AI活用', x_username: 'alice' }).visible)
      .toEqual([true, false, false]);
    expect(evaluateFormVisibility(fields, { topic: 'プログラミング', x_username: 'bob' }).visible)
      .toEqual([true, true, false]);
    expect(evaluateFormVisibility(fields, { topic: 'プログラミング', x_username: 'alice' }).visible)
      .toEqual([true, true, true]);
  });
});

describe('long chains', () => {
  test('evaluates a 10,000-field dependency chain without recursion', () => {
    // Each field depends on the NEXT one, so evaluating f0 first has to walk
    // the whole chain (the recursive version threw RangeError here).
    const n = 10_000;
    const last = n - 1;
    const fields = Array.from({ length: n }, (_, i) =>
      i === last
        ? { name: `f${i}`, type: 'text' }
        : { name: `f${i}`, type: 'text', showIf: { field: `f${i + 1}`, in: ['y'] } },
    );
    const allYes = Object.fromEntries(fields.map((f) => [f.name, 'y']));
    expect(evaluateFormVisibility(fields, allYes).visible.every(Boolean)).toBe(true);

    const brokenAtRoot = { ...allYes, [`f${last}`]: 'n' };
    const result = evaluateFormVisibility(fields, brokenAtRoot);
    expect(result.visible[last]).toBe(true);
    expect(result.visible.slice(0, last).some(Boolean)).toBe(false);
    expect(result.hiddenNames.size).toBe(n - 1);
  });

  test('the save-time check of a 10,000-field straight chain is linear (fast)', () => {
    const n = 10_000;
    const chain = (reverse: boolean) =>
      Array.from({ length: n }, (_, i) => {
        const parent = reverse ? i + 1 : i - 1;
        return parent < 0 || parent >= n
          ? { name: `f${i}`, type: 'text' }
          : { name: `f${i}`, type: 'text', showIf: { field: `f${parent}`, in: ['y'] } };
      });
    const started = performance.now();
    expect(validateFieldConditions(chain(false), { hasSubmitWebhook: false })).toBeNull();
    expect(validateFieldConditions(chain(true), { hasSubmitWebhook: false })).toBeNull();
    // The quadratic version took seconds on 10,000 fields.
    expect(performance.now() - started).toBeLessThan(500);

    const looped = chain(false);
    looped[0] = { name: 'f0', type: 'text', showIf: { field: `f${n - 1}`, in: ['y'] } };
    expect(validateFieldConditions(looped, { hasSubmitWebhook: false })).toMatch(/form a cycle/);
  });
});

describe('validateFieldConditions (save-time check)', () => {
  const noWebhook = { hasSubmitWebhook: false };

  test('fields without any showIf are not checked (existing forms keep working)', () => {
    const dup = [
      { name: 'a', type: 'text' },
      { name: 'a', type: 'text' }, // duplicate, but no showIf in the form
    ];
    expect(validateFieldConditions(dup, noWebhook)).toBeNull();
    expect(validateFieldConditions(dup, { hasSubmitWebhook: true })).toBeNull();
    expect(validateFieldConditions(undefined, noWebhook)).toBeNull();
    expect(validateFieldConditions('not-an-array', noWebhook)).toBeNull();
    expect(validateFieldConditions([{ name: 'a', type: 'text', showIf: null }], { hasSubmitWebhook: true })).toBeNull();
  });

  test('names without control characters (including U+0080 and non-ASCII) are fine', () => {
    expect(validateFieldConditions([
      { name: 'テーマ', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'a b\u0080', type: 'text', showIf: { field: 'テーマ', in: ['x'] } },
    ], noWebhook)).toBeNull();
  });

  test('control characters are not checked on forms without showIf', () => {
    expect(validateFieldConditions([{ name: 'a\rb' , type: 'text'}], noWebhook)).toBeNull();
  });

  test('storedFieldsHaveConditions reads stored JSON safely', () => {
    expect(storedFieldsHaveConditions(JSON.stringify(consultationFields))).toBe(true);
    expect(storedFieldsHaveConditions(JSON.stringify([{ name: 'a' , type: 'text'}]))).toBe(false);
    expect(storedFieldsHaveConditions('not json')).toBe(false);
    expect(storedFieldsHaveConditions(null)).toBe(false);
    expect(storedFieldsHaveConditions(undefined)).toBe(false);
  });

  test('LF line breaks are allowed in options and showIf.in', () => {
    expect(validateFieldConditions([
      { name: 'a', type: 'radio', options: ['A\nB'] },
      { name: 'b', type: 'text', showIf: { field: 'a', in: ['A\nB'] } },
    ], noWebhook)).toBeNull();
  });

  test('accepts a well-formed conditional form without a webhook', () => {
    expect(validateFieldConditions(consultationFields, noWebhook)).toBeNull();
  });

  test('rejects showIf together with a submit webhook', () => {
    expect(validateFieldConditions(consultationFields, { hasSubmitWebhook: true }))
      .toMatch(/cannot be used on a form with a submit webhook/);
  });

  test.each([
    [
      'duplicate names',
      [
        { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
        { name: 'note', type: 'text', showIf: { field: 'topic', in: ['A'] } },
        { name: 'note', type: 'text', showIf: { field: 'topic', in: ['B'] } },
      ],
      /duplicate field name "note"/,
    ],
    ['a CR in a name', [{ name: 'a' , type: 'text'}, { name: 'a\rb', type: 'text', showIf: { field: 'a', in: ['x'] } }], /contains a control character/],
    ['a LF in a name', [{ name: 'a\nb' , type: 'text'}, { name: 'c', type: 'text', showIf: { field: 'a\nb', in: ['x'] } }], /contains a control character/],
    ['a NUL in a name', [{ name: 'a\u0000' , type: 'text'}, { name: 'c', type: 'text', showIf: { field: 'a\u0000', in: ['x'] } }], /contains a control character/],
    ['a DEL in a name', [{ name: 'a\u007f' , type: 'text'}, { name: 'c', type: 'text', showIf: { field: 'a\u007f', in: ['x'] } }], /contains a control character/],
    ['_skipWebhook name', [{ name: 'a', type: 'text' }, { name: '_skipWebhook', type: 'text', showIf: { field: 'a', in: ['x'] } }], /"_skipWebhook" is reserved/],
    ['_webhookVerified name', [{ name: 'a', type: 'text' }, { name: '_webhookVerified', type: 'text', showIf: { field: 'a', in: ['x'] } }], /"_webhookVerified" is reserved/],
    ['_webhookResult name', [{ name: 'a', type: 'text' }, { name: '_webhookResult', type: 'text', showIf: { field: 'a', in: ['x'] } }], /"_webhookResult" is reserved/],
    ['__proto__ name', [{ name: 'a' , type: 'text'}, { name: '__proto__', type: 'text', showIf: { field: 'a', in: ['x'] } }], /"__proto__" is reserved/],
    ['constructor name', [{ name: 'constructor' , type: 'text'}, { name: 'b', type: 'text', showIf: { field: 'constructor', in: ['x'] } }], /"constructor" is reserved/],
    ['prototype name', [{ name: 'prototype' , type: 'text'}, { name: 'b', type: 'text', showIf: { field: 'a', in: ['x'] } }], /"prototype" is reserved/],
    ['a CR in an option', [{ name: 'a', type: 'radio', options: ['A\rB'] }, { name: 'b', type: 'text', showIf: { field: 'a', in: ['A'] } }], /an option of "a" contains a control character/],
    ['a TAB in an option', [{ name: 'a', type: 'radio', options: ['A\tB'] }, { name: 'b', type: 'text', showIf: { field: 'a', in: ['A'] } }], /an option of "a" contains a control character/],
    ['a CR in showIf.in', [{ name: 'a', type: 'radio', options: ['A'] }, { name: 'b', type: 'text', showIf: { field: 'a', in: ['A\r'] } }], /a showIf.in value on "b" contains a control character/],
    ['a DEL in showIf.in', [{ name: 'a', type: 'radio', options: ['A'] }, { name: 'b', type: 'text', showIf: { field: 'a', in: ['A\u007f'] } }], /a showIf.in value on "b" contains a control character/],
    ['blank option', [{ name: 'a', type: 'checkbox', options: ['A', ' '] }, { name: 'b', type: 'text', showIf: { field: 'a', in: ['A'] } }], /"a" needs at least one option, all non-blank strings/],
    ['field not a string', [{ name: 'a' , type: 'text'}, { name: 'b', type: 'text', showIf: { field: 1, in: ['x'] } }], /invalid showIf on "b"/],
    ['in not an array', [{ name: 'a' , type: 'text'}, { name: 'b', type: 'text', showIf: { field: 'a', in: 'x' } }], /invalid showIf on "b"/],
    ['in with non-strings', [{ name: 'a' , type: 'text'}, { name: 'b', type: 'text', showIf: { field: 'a', in: [1] } }], /invalid showIf on "b"/],
    ['showIf not an object', [{ name: 'a' , type: 'text'}, { name: 'b', type: 'text', showIf: 'a' }], /invalid showIf on "b"/],
    ['unknown field', [{ name: 'a' , type: 'text'}, { name: 'b', type: 'text', showIf: { field: 'zzz', in: ['x'] } }], /unknown field "zzz"/],
    ['self reference', [{ name: 'a', type: 'text', showIf: { field: 'a', in: ['x'] } }], /refers to itself/],
    [
      'cycle',
      [
        { name: 'a', type: 'text', showIf: { field: 'c', in: ['x'] } },
        { name: 'b', type: 'text', showIf: { field: 'a', in: ['x'] } },
        { name: 'c', type: 'text', showIf: { field: 'b', in: ['x'] } },
      ],
      /form a cycle/,
    ],
  ])('rejects %s', (_label, fields, message) => {
    expect(validateFieldConditions(fields, noWebhook)).toMatch(message);
  });
});

describe('line breaks (HTML turns CR in attribute values into LF)', () => {
  test('normalizeNewlines unifies CRLF and CR to LF', () => {
    expect(normalizeNewlines('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
  });

  test('an option and `in` written with CR match the LF value the browser sends', () => {
    const fields = [
      { name: 'topic', type: 'radio', options: ['AI\r活用', 'その他'] },
      { name: 'ai', type: 'text', showIf: { field: 'topic', in: ['AI\r活用'] } },
      { name: 'tags', type: 'checkbox', options: ['x\r\ny'] },
      { name: 'xy', type: 'text', showIf: { field: 'tags', in: ['x\ny'] } },
    ];
    // What the browser sends after parsing value="AI\r活用" is "AI\n活用".
    expect(evaluateFormVisibility(fields, { topic: 'AI\n活用', tags: ['x\ny'] }).visible)
      .toEqual([true, true, true, true]);
    expect(evaluateFormVisibility(fields, { topic: 'AI\r\n活用', tags: ['x\ry'] }).visible)
      .toEqual([true, true, true, true]);
    expect(validateAnswerOptions(fields, { topic: 'AI\n活用', tags: ['x\ny'] })).toBeNull();
  });
});

describe('fieldDefinitionError: one strict check for save time and run time', () => {
  const ok = consultationFields;

  test('a definition that can be saved today passes', () => {
    expect(fieldDefinitionError(ok)).toBeNull();
    expect(conditionsEnabled(ok, { hasSubmitWebhook: false, usedByWebinar: false })).toBe(true);
  });

  test.each([
    ['a field without a name', [...ok, { label: '備考', type: 'text' }], /field #4 has no name/],
    ['an empty name', [...ok, { name: '', label: '空', type: 'text' }], /field #4 has no name/],
    ['a non-string name', [...ok, { name: 5, label: '数', type: 'text' }], /field #4 has no name/],
    ['a non-object field', [...ok, 'junk'], /field #4 has no name/],
    [
      'a nameless field next to name "undefined"',
      [...ok, { label: '無名', type: 'text' }, { name: 'undefined', label: 'u', type: 'text', showIf: { field: 'topic', in: ['AI活用'] } }],
      /field #4 has no name/,
    ],
    ['x_username as a radio', [...ok, { name: 'x_username', label: 'X', type: 'radio', options: ['a'] }], /"x_username" must be of type "text"/],
    ['x_username as a checkbox', [...ok, { name: 'x_username', label: 'X', type: 'checkbox', options: ['a'] }], /"x_username" must be of type "text"/],
    ['a radio without options', [...ok, { name: 'r', label: 'r', type: 'radio' }], /"r" needs at least one option, all non-blank strings/],
    ['a radio with options: []', [...ok, { name: 'r0', label: 'r', type: 'radio', options: [] }], /"r0" needs at least one option/],
    ['an optional checkbox with options: []', [...ok, { name: 'c0', label: 'c', type: 'checkbox', options: [] }], /"c0" needs at least one option/],
    ['a required select with options: []', [...ok, { name: 's0', label: 's', type: 'select', required: true, options: [] }], /"s0" needs at least one option/],
    ['a select with a blank option', [...ok, { name: 's', label: 's', type: 'select', options: ['A', '  '] }], /"s" needs at least one option/],
    ['a checkbox with a non-string option', [...ok, { name: 'c', label: 'c', type: 'checkbox', options: ['A', 1] }], /"c" needs at least one option/],
  ])('rejects %s, at save time and at run time', (_label, fields, message) => {
    expect(fieldDefinitionError(fields as unknown[])).toMatch(message);
    expect(validateFieldConditions(fields, { hasSubmitWebhook: false })).toMatch(message);
    expect(conditionsEnabled(fields as unknown[], { hasSubmitWebhook: false, usedByWebinar: false })).toBe(false);
  });

  test.each([
    ['hidden', 'hidden'],
    ['missing', undefined],
    ['not a string', 5],
    ['a different case', 'Text'],
    ['an empty string', ''],
  ])('rejects a field whose type is %s', (_label, type) => {
    const fields = [
      ...ok,
      { name: 'secret', label: '隠し', required: true, ...(type === undefined ? {} : { type }), showIf: { field: 'topic', in: ['AI活用'] } },
    ];
    expect(fieldDefinitionError(fields)).toBe(
      'fields: "secret" has an unsupported type (one of text, email, tel, number, textarea, select, radio, checkbox, date is required when showIf is used)',
    );
    expect(conditionsEnabled(fields, { hasSubmitWebhook: false, usedByWebinar: false })).toBe(false);
  });

  test('every SDK FormField type is accepted', () => {
    for (const type of FORM_FIELD_TYPES) {
      const field = ['radio', 'select', 'checkbox'].includes(type)
        ? { name: 'f', label: 'f', type, options: ['A'] }
        : { name: 'f', label: 'f', type };
      expect(fieldDefinitionError([...ok, field])).toBeNull();
    }
  });

  test('FORM_FIELD_TYPES equals FormField["type"] in packages/sdk/src/types.ts', () => {
    const sdk = readFileSync(join(process.cwd(), '../../packages/sdk/src/types.ts'), 'utf8');
    const block = sdk.slice(sdk.indexOf('export interface FormField {'));
    const union = /\n\s*type:\s*([^\n]+)/.exec(block)?.[1] ?? '';
    const sdkTypes = [...union.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(sdkTypes.length).toBeGreaterThan(0);
    expect([...FORM_FIELD_TYPES].sort()).toEqual([...sdkTypes].sort());
  });

  test('x_username as text is fine', () => {
    expect(fieldDefinitionError([...ok, { name: 'x_username', label: 'X', type: 'text' }])).toBeNull();
  });
});

describe('validateAnswerOptions (submit-time check on showIf forms)', () => {
  const fields = [
    { name: 'topic', type: 'radio', options: ['AI活用', 'プログラミング'] },
    { name: 'plan', type: 'select', options: ['A', 'B'] },
    { name: 'tags', type: 'checkbox', options: ['x', 'y'] },
    { name: 'memo', type: 'text' },
  ];

  test('accepts options, unanswered values and free text', () => {
    expect(validateAnswerOptions(fields, { topic: 'AI活用', plan: 'B', tags: ['x', 'y'], memo: 'anything' })).toBeNull();
    expect(validateAnswerOptions(fields, { topic: '', plan: '', tags: [] })).toBeNull();
    expect(validateAnswerOptions(fields, {})).toBeNull();
  });

  test.each([
    ['a radio value outside the options', { topic: 'その他' }, /topic: "その他" is not one of the options/],
    ['a blank radio value (not "")', { topic: ' ' }, /topic: " " is not one of the options/],
    ['a select value outside the options', { plan: 'C' }, /plan: "C" is not one of the options/],
    ['a checkbox element outside the options', { tags: ['x', 'z'] }, /tags: "z" is not one of the options/],
    ['an empty checkbox element', { tags: [''] }, /tags: "" is not one of the options/],
  ])('rejects %s', (_label, answers, message) => {
    expect(validateAnswerOptions(fields, answers as Record<string, unknown>)).toMatch(message);
  });

  test('a radio without options accepts only unanswered', () => {
    expect(validateAnswerOptions([{ name: 'r', type: 'radio' }], { r: 'x' })).toMatch(/not one of the options/);
    expect(validateAnswerOptions([{ name: 'r', type: 'radio' }], { r: '' })).toBeNull();
  });
});

describe('validateAnswerShapes (submit-time check on showIf forms)', () => {
  const fields = [
    { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
    { name: 'tags', type: 'checkbox' },
    { name: 'memo', type: 'textarea' },
  ];

  test('accepts strings for non-checkbox fields and string arrays for checkbox; ignores unknown keys and missing ones', () => {
    expect(validateAnswerShapes(fields, { topic: 'A', tags: ['x', ''], memo: '', extra: 123 })).toBeNull();
    expect(validateAnswerShapes(fields, {})).toBeNull();
  });

  test.each([
    ['array for radio', { topic: ['A'] }, /topic: expected a string/],
    ['null for text', { memo: null }, /memo: expected a string/],
    ['number for text', { memo: 5 }, /memo: expected a string/],
    ['string for checkbox', { tags: 'x' }, /tags: expected an array of strings/],
    ['non-strings in checkbox', { tags: ['x', 1] }, /tags: expected an array of strings/],
  ])('rejects %s', (_label, answers, message) => {
    expect(validateAnswerShapes(fields, answers as Record<string, unknown>)).toMatch(message);
  });
});


describe('formFieldWrapperAttrs', () => {
  test('adds data-field-name, and hidden when the field starts hidden', () => {
    expect(formFieldWrapperAttrs('topic', false)).toBe(' data-field-name="topic"');
    expect(formFieldWrapperAttrs('ai_tools', true)).toBe(' data-field-name="ai_tools" hidden');
  });

  test('escapes the field name in the attribute', () => {
    expect(formFieldWrapperAttrs('a"b<c>&', false)).toBe(' data-field-name="a&quot;b&lt;c&gt;&amp;"');
  });

  test('a field without a string name gets no attributes (and does not throw)', () => {
    expect(formFieldWrapperAttrs(undefined, false)).toBe('');
    expect(formFieldWrapperAttrs(null, true)).toBe('');
    expect(formFieldWrapperAttrs(5, false)).toBe('');
  });
});

describe('fields without a string name', () => {
  test('are never conditional and cannot be referred to', () => {
    const fields = [
      { label: '備考', type: 'text', showIf: { field: 'topic', in: ['x'] } }, // no name
      { name: 'topic', type: 'radio', options: ['A', 'B', 'AI活用', 'プログラミング', 'x'] },
      { name: 'b', type: 'text', showIf: { field: 'undefined', in: [''] } },
    ];
    const result = evaluateFormVisibility(fields, {});
    expect(result.visible[0]).toBe(true);
    // 'undefined' is not a field name, so b's showIf fails open.
    expect(result.visible[2]).toBe(true);
  });
});

