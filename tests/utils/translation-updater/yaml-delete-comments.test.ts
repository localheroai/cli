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
});
