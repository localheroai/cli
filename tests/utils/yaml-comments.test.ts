import { describe, it, expect } from '@jest/globals';
import { readSourceYamlComments } from '../../src/utils/yaml-comments.js';

const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

describe('readSourceYamlComments', () => {
  it('reads the comment lines directly above a key as its own description', () => {
    const content = lines(
      'en:',
      '  page:',
      '    # Heading of the user list',
      '    # Shown above the table',
      '    title: Users',
      '    intro: All users'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      'page.title': { own: 'Heading of the user list\nShown above the table', parents: [] }
    });
  });

  it('reads an inline comment, after the lines above it', () => {
    const content = lines(
      'en:',
      '  # Button label',
      '  save: Save # keep it short',
      '  cancel: "Cancel" # on the dialog'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      save: { own: 'Button label\nkeep it short', parents: [] },
      cancel: { own: 'on the dialog', parents: [] }
    });
  });

  it('gives a parent comment to every key below it, outermost first', () => {
    const content = lines(
      'en:',
      '  # Admin area',
      '  admin:',
      '    users: # User management',
      '      # Toast after deleting',
      '      deleted: User deleted',
      '      list:',
      '        empty: No users'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      'admin.users.deleted': { own: 'Toast after deleting', parents: ['Admin area', 'User management'] },
      'admin.users.list.empty': { parents: ['Admin area', 'User management'] }
    });
  });

  it('lets a blank line break the link between a comment and a key', () => {
    const content = lines(
      'en:',
      '  # ---- Users ----',
      '',
      '  title: Users',
      '  # ---- Settings ----',
      '',
      '  # Page heading',
      '  settings: Settings'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      settings: { own: 'Page heading', parents: [] }
    });
  });

  it('ignores the locale wrapper and the file header', () => {
    const content = lines(
      '# Copyright 2026 Acme',
      'en: # generated',
      '  title: Users'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({});
  });

  it('reads a file without a wrapper', () => {
    const content = lines('# Heading', 'title: Users');

    expect(readSourceYamlComments(content, 'en')).toEqual({ title: { own: 'Heading', parents: [] } });
  });

  it('reads only the given subtree of a multi-language file', () => {
    const content = lines(
      'en:',
      '  # Heading',
      '  title: Users',
      'sv:',
      '  # Rubrik',
      '  title: Användare'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({ title: { own: 'Heading', parents: [] } });
  });

  it('uses a plural group comment as the forms\' own, unless a form has its own', () => {
    const content = lines(
      'en:',
      '  # Number of unread messages',
      '  messages:',
      '    # Exactly one',
      '    one: 1 message',
      '    other: "%{count} messages"'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      'messages.one': { own: 'Exactly one', parents: [] },
      'messages.other': { own: 'Number of unread messages', parents: [] }
    });
  });

  it('names quoted dotted keys the way the payload does', () => {
    const content = lines('en:', '  # Dotted', '  "a.b": X');

    expect(readSourceYamlComments(content, 'en')).toEqual({ 'a.b': { own: 'Dotted', parents: [] } });
  });

  it('does not read # lines inside a block scalar as comments', () => {
    const content = lines(
      'en:',
      '  body: |',
      '    # Not a comment',
      '  title: Users'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({});
  });

  it('keeps an inline comment and the next key\'s comment apart', () => {
    const content = lines(
      'en:',
      '  title: Users # title inline',
      '    # next own',
      '  next: Next'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      title: { own: 'title inline', parents: [] },
      next: { own: 'next own', parents: [] }
    });
  });

  it('reads a comment indented differently from its key', () => {
    const content = lines('en:', ' # Heading', '  title: Users');

    expect(readSourceYamlComments(content, 'en')).toEqual({ title: { own: 'Heading', parents: [] } });
  });

  it('gives keys on a flow mapping line no comment of their own', () => {
    const content = lines(
      '# Copyright',
      'en: {title: Users,',
      '     next: Next}'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({});
  });

  it('keeps a flow mapping key\'s parent comment', () => {
    const content = lines('en:', '  # Section', '  section: {title: Users}');

    expect(readSourceYamlComments(content, 'en')).toEqual({ 'section.title': { parents: ['Section'] } });
  });

  it('reads CRLF files', () => {
    const content = 'en:\r\n  # Heading\r\n  title: Users # inline\r\n';

    expect(readSourceYamlComments(content, 'en')).toEqual({ title: { own: 'Heading\ninline', parents: [] } });
  });

  it('describes a key whose value is an array or empty', () => {
    const content = lines('en:', '  # Weekdays', '  days:', '    - Mon', '  # Unused', '  blank:');

    expect(readSourceYamlComments(content, 'en')).toEqual({
      days: { own: 'Weekdays', parents: [] },
      blank: { own: 'Unused', parents: [] }
    });
  });

  it('returns an empty map for a file without comments', () => {
    expect(readSourceYamlComments(lines('en:', '  title: Users'), 'en')).toEqual({});
  });

  // An empty map would clear every description in the file, so a file that can't
  // be read sends no map at all.
  it('returns nothing for a file it can\'t read', () => {
    expect(readSourceYamlComments('en: [unclosed', 'en')).toBeUndefined();
    expect(readSourceYamlComments(lines('en:', '  # Title', '  a: "x"#c'), 'en')).toBeUndefined();
    expect(readSourceYamlComments(lines('en:', '  a: x', '---'), 'en')).toBeUndefined();
    expect(readSourceYamlComments('', 'en')).toBeUndefined();
  });

  it('reads an inline comment after a flow array or a block scalar header', () => {
    const content = lines(
      'en:',
      '  days: [Mon, Tue] # Weekday names',
      '  body: | # Email body',
      '    Hello',
      '  lines: # Address lines',
      '    - Street'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      days: { own: 'Weekday names', parents: [] },
      body: { own: 'Email body', parents: [] },
      lines: { own: 'Address lines', parents: [] }
    });
  });

  it('follows a map alias so descriptions use the names the keys get', () => {
    const content = lines(
      'shared: &common',
      '  # Page heading',
      '  title: Users',
      'en:',
      '  # User list',
      '  users: *common'
    );

    expect(readSourceYamlComments(content, 'en')).toEqual({
      'users.title': { own: 'Page heading', parents: ['User list'] }
    });
  });
});
