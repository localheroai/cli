import { describe, it, expect } from '@jest/globals';
import yaml from 'yaml';
import { spliceYamlDelete } from '../../../src/utils/translation-updater/yaml-splicer.js';
import { readSourceYamlComments } from '../../../src/utils/yaml-comments.js';

const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

function remove(source: string, keys: string[]): string {
  return spliceYamlDelete(source, yaml.parseDocument(source), keys, 'en').output;
}

describe('spliceYamlDelete with comments', () => {
  it('removes the comment of a deleted key and keeps the next key\'s', () => {
    const source = lines(
      'en:',
      '  # Old heading',
      '   # second line, indented differently',
      '  old: Old # inline',
      '  # Page heading',
      '  title: Users'
    );

    expect(remove(source, ['old'])).toBe(lines('en:', '  # Page heading', '  title: Users'));
  });

  it('keeps a comment separated from the deleted key by a blank line', () => {
    const source = lines('en:', '  # ---- Users ----', '', '  old: Old', '  title: Users');

    expect(remove(source, ['old'])).toBe(lines('en:', '  # ---- Users ----', '', '  title: Users'));
  });

  it('removes a collapsed parent\'s comment with it', () => {
    const source = lines('en:', '  # Admin area', '  admin:', '    # Toast', '    deleted: Deleted', '  title: Users');

    expect(remove(source, ['admin.deleted'])).toBe(lines('en:', '  title: Users'));
  });

  it('keeps the next key\'s comment when the deleted value has an inline comment', () => {
    const source = lines('en:', '  old: Old # inline', '    # next own', '  next: Next');

    const output = remove(source, ['old']);

    expect(readSourceYamlComments(output, 'en')).toEqual({ next: { own: 'next own', parents: [] } });
  });

  it('keeps the file header when the last key goes', () => {
    const source = lines('# Copyright 2026 Acme', 'en:', '  # Heading', '  title: Users');

    expect(remove(source, ['title'])).toBe(lines('# Copyright 2026 Acme'));
  });

  it('never moves a deleted key\'s description onto another key', () => {
    const source = lines('en:', '  # A', '  a: A', '  # B', '  b: B', '  c: C', '  # D', '  d: D');

    const output = remove(source, ['a', 'c']);

    expect(readSourceYamlComments(output, 'en')).toEqual({
      b: { own: 'B', parents: [] },
      d: { own: 'D', parents: [] }
    });
  });

  it('keeps the rest of a flow mapping line', () => {
    const source = lines('en:', '  group: {keep: Keep, old: Old}', '  title: Users');

    expect(yaml.parse(remove(source, ['group.old']))).toEqual({ en: { group: { keep: 'Keep' }, title: 'Users' } });
  });

  it('keeps the next key\'s comment when the deleted group ends just above it', () => {
    const source = lines('en:', '  g:', '    a: 1', '    # about c', '  c: z');

    expect(readSourceYamlComments(remove(source, ['g.a']), 'en')).toEqual({ c: { own: 'about c', parents: [] } });
  });

  describe('value shapes', () => {
    const cases: Array<[string, string]> = [
      ['an empty value', '  a:'],
      ['an empty value with a comment', '  a: # note'],
      ['an array', '  a:\n    - x\n    - y'],
      ['a kept block scalar', '  a: |+\n    text\n'],
      ['a stripped block scalar', '  a: |-\n    text'],
      ['a folded block scalar', '  a: >\n    long\n    text'],
      ['a multi-line quoted value', '  a: "one\n    two"'],
      ['a multi-line plain value', '  a: one\n    two'],
      ['a nested map', '  a:\n    inner: x']
    ];

    it.each(cases)('deletes %s and keeps the next key', (_shape, entry) => {
      expect(remove(`en:\n${entry}\n  b: x\n`, ['a'])).toBe(lines('en:', '  b: x'));
    });

    it('deletes the last key of a file without a trailing newline', () => {
      expect(remove('en:\n  b: x\n  a: y', ['a'])).toBe(lines('en:', '  b: x'));
    });
  });
});
