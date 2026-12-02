import { describe, expect, test } from 'vitest';
import {
  evaluateFormVisibility,
  formHasConditions,
  parseShowIf,
  wrapFormFieldHtml,
} from './form-visibility.js';

const consultationFields = [
  { name: 'topic', label: '相談テーマ', type: 'radio', options: ['AI活用', 'プログラミング'] },
  { name: 'ai_tools', label: 'AIツール', type: 'text', showIf: { field: 'topic', in: ['AI活用'] } },
  {
    name: 'language',
    label: '言語',
    type: 'select',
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
      { name: 'topic', type: 'radio' },
      { name: 'level', type: 'radio', showIf: { field: 'topic', in: ['プログラミング'] } },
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
      { name: 'level', type: 'radio', showIf: { field: 'topic', in: ['プログラミング'] } },
      { name: 'topic', type: 'radio' },
    ];
    expect(evaluateFormVisibility(fields, { topic: 'AI活用', level: '上級' }).visible)
      .toEqual([false, false, true]);
  });

  test('malformed showIf fails open (field is shown)', () => {
    const fields = [
      { name: 'topic', type: 'radio' },
      { name: 'a', type: 'text', showIf: { field: 1, in: ['x'] } },
      { name: 'b', type: 'text', showIf: { field: 'topic', in: 'AI活用' } },
      { name: 'c', type: 'text', showIf: 'topic' },
      { name: 'd', type: 'text', showIf: null },
    ];
    expect(evaluateFormVisibility(fields, { topic: 'other' }).visible).toEqual([true, true, true, true, true]);
  });

  test('showIf pointing at a field that does not exist fails open', () => {
    const fields = [
      { name: 'topic', type: 'radio' },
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
      { name: 'topic', type: 'radio' },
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

describe('wrapFormFieldHtml', () => {
  test('wraps a field with data-field-name and no hidden attribute when shown', () => {
    const html = wrapFormFieldHtml('topic', '<label>テーマ</label>', false);
    expect(html).toContain('<div class="form-field" data-field-name="topic">');
    expect(html).toContain('<label>テーマ</label>');
    expect(html).not.toContain(' hidden');
  });

  test('adds the hidden attribute when the field starts hidden', () => {
    expect(wrapFormFieldHtml('ai_tools', '', true))
      .toContain('<div class="form-field" data-field-name="ai_tools" hidden>');
  });

  test('escapes the field name in the attribute', () => {
    expect(wrapFormFieldHtml('a"b<c>&', '', false))
      .toContain('data-field-name="a&quot;b&lt;c&gt;&amp;"');
  });
});
