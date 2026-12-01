import { describe, it, expect } from '@jest/globals';
import { batchKeysWithMissing } from '../../src/utils/translation-utils.js';
import type { TranslationFile } from '../../src/types/index.js';

const yamlFile = (content: string): TranslationFile => ({
  path: 'config/locales/en.yml',
  format: 'yml',
  locale: 'en',
  content: Buffer.from(content).toString('base64')
});

const missing = (keys: Record<string, unknown>) => ({
  'sv:config/locales/en.yml': {
    locale: 'sv',
    path: 'config/locales/en.yml',
    targetPath: 'config/locales/sv.yml',
    keys,
    keyCount: Object.keys(keys).length
  }
});

describe('batchKeysWithMissing comments', () => {
  it('gives every batch of a YAML file the comments of its own keys', () => {
    const rows = ['en:', '  # First key', '  key_0000: K'];
    const keys: Record<string, string> = { key_0000: 'K' };
    for (let i = 1; i < 250; i++) {
      const name = `key_${String(i).padStart(4, '0')}`;
      rows.push(`  ${name}: K`);
      keys[name] = 'K';
    }
    rows.push('  # Last key', '  key_0250: K');
    keys.key_0250 = 'K';

    const { batches } = batchKeysWithMissing([yamlFile(`${rows.join('\n')}\n`)], missing(keys));

    expect(batches).toHaveLength(2);
    expect(batches[0].sourceFile.comments).toEqual({ key_0000: { own: 'First key', parents: [] } });
    expect(batches[1].sourceFile.comments).toEqual({ key_0250: { own: 'Last key', parents: [] } });
  });

  it('sends an empty map when the batch\'s keys have no comments', () => {
    const { batches } = batchKeysWithMissing(
      [yamlFile('en:\n  # Other\n  other_key: O\n  title: Users\n')],
      missing({ title: 'Users' })
    );

    expect(batches[0].sourceFile.comments).toEqual({});
  });

  it('names the .other a generated plural form is translated from', () => {
    const { batches } = batchKeysWithMissing(
      [yamlFile('en:\n  # Unread count\n  messages:\n    one: 1 message\n    other: "%{count} messages"\n')],
      missing({ 'messages.few': { value: '%{count} messages', sourceKey: 'messages.other' } })
    );

    expect(batches[0].sourceFile.comments).toEqual({ 'messages.other': { own: 'Unread count', parents: [] } });
  });

  it('sends no comments for a JSON file', () => {
    const json: TranslationFile = {
      path: 'locales/en.json',
      format: 'json',
      locale: 'en',
      content: Buffer.from('{"title": "Users"}').toString('base64')
    };
    const { batches } = batchKeysWithMissing([json], {
      'sv:locales/en.json': { locale: 'sv', path: 'locales/en.json', targetPath: 'locales/sv.json', keys: { title: 'Users' }, keyCount: 1 }
    });

    expect(batches[0].sourceFile).not.toHaveProperty('comments');
  });
});
