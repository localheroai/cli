import { isMap, isScalar, LineCounter, parseDocument, type Document, type Pair, type YAMLMap } from 'yaml';
import { CLDR_PLURAL_CATEGORIES } from './translation-updater/common.js';

export interface KeyComment {
  own?: string;
  parents: string[];
}

export type KeyComments = Record<string, KeyComment>;

interface LineRange {
  start: number;
  end: number;
}

// Comments are located by source line: the yaml library merges comments from
// different places into one field, so its comment fields can't tell them apart.
class CommentSource {
  readonly doc: Document.Parsed;
  private readonly lineCounter = new LineCounter();
  private readonly lineTexts: string[];
  private readonly scalarLines = new Set<number>();

  constructor(readonly content: string) {
    this.doc = parseDocument(content, { lineCounter: this.lineCounter, uniqueKeys: false });
    this.lineTexts = content.split('\n').map(line => line.replace(/\r$/, ''));
    this.markScalarLines(this.doc.contents);
  }

  get valid(): boolean {
    return this.doc.errors.length === 0;
  }

  lineOf(offset: number): number {
    return this.lineCounter.linePos(offset).line - 1;
  }

  lineStart(line: number): number {
    return line === 0 ? 0 : this.lineCounter.lineStarts[line];
  }

  startsOwnLine(offset: number): boolean {
    const line = this.lineOf(offset);
    return this.content.slice(this.lineStart(line), offset).trim() === '';
  }

  // The comment-only lines directly above a line, up to a blank or any other line.
  commentLinesAbove(line: number): LineRange | null {
    let start = line;
    while (start > 0 && this.isCommentLine(start - 1)) start--;
    return start === line ? null : { start, end: line };
  }

  commentAbove(keyOffset: number): string | undefined {
    if (!this.startsOwnLine(keyOffset)) return undefined;
    const range = this.commentLinesAbove(this.lineOf(keyOffset));
    if (!range) return undefined;
    return commentText(this.lineTexts.slice(range.start, range.end));
  }

  // The comment after a key's value on the key's own line.
  inlineComment(pair: Pair): string | undefined {
    const key = pair.key;
    if (!isScalar(key) || !key.range) return undefined;
    const line = this.lineOf(key.range[0]);
    const value = pair.value;
    let from = key.range[1];
    if (isScalar(value) && value.range && this.lineOf(value.range[1]) === line) {
      from = Math.max(from, value.range[1]);
    } else if (isScalar(value) && value.range && this.lineOf(value.range[0]) === line) {
      return undefined;
    }
    const rest = this.lineTexts[line].slice(from - this.lineStart(line)).replace(/^\s*:?\s*/, '');
    return rest.startsWith('#') ? commentText([rest]) : undefined;
  }

  private isCommentLine(line: number): boolean {
    return !this.scalarLines.has(line) && this.lineTexts[line].trim().startsWith('#');
  }

  private markScalarLines(node: unknown): void {
    if (isMap(node)) {
      for (const pair of node.items) {
        this.markScalarLines(pair.key);
        this.markScalarLines(pair.value);
      }
    } else if (node && typeof node === 'object' && 'items' in node && Array.isArray(node.items)) {
      node.items.forEach(item => this.markScalarLines(item));
    } else if (isScalar(node) && node.range) {
      const last = this.lineOf(Math.max(node.range[0], node.range[1] - 1));
      for (let line = this.lineOf(node.range[0]); line <= last; line++) this.scalarLines.add(line);
    }
  }
}

/**
 * Where a key's comment lines start, so a key can be deleted together with its
 * description. Returns the key's own offset when it has none.
 */
export function commentStartFinder(content: string): (keyOffset: number) => number {
  const source = new CommentSource(content);
  return (keyOffset) => {
    if (!source.valid || !source.startsOwnLine(keyOffset)) return keyOffset;
    const range = source.commentLinesAbove(source.lineOf(keyOffset));
    return range ? source.lineStart(range.start) : keyOffset;
  };
}

function commentText(rows: string[]): string | undefined {
  const text = rows.map(row => row.trim().replace(/^#\s?/, '').trimEnd()).join('\n').trim();
  return text || undefined;
}

function joinComments(...parts: (string | undefined)[]): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined);
  return present.length > 0 ? present.join('\n') : undefined;
}

function isPluralGroup(map: YAMLMap): boolean {
  return map.items.length >= 2 && map.items.every(pair =>
    isScalar(pair.key) && CLDR_PLURAL_CATEGORIES.includes(String(pair.key.value)) && !isMap(pair.value)
  );
}

function subtree(source: CommentSource, path: string[]): YAMLMap | null {
  const node = path.length > 0 ? source.doc.getIn(path, true) : source.doc.contents;
  return isMap(node) ? node : null;
}

/**
 * Reads key descriptions from the comments in a YAML file. `path` is the subtree
 * that holds the keys (the locale wrapper, if any), so names match the payload.
 */
export function readYamlComments(content: string, path: string[]): KeyComments {
  const source = new CommentSource(content);
  return source.valid ? commentsBelow(source, subtree(source, path)) : {};
}

// Keys of a source file are named without its locale wrapper, if it has one.
export function readSourceYamlComments(content: string, sourceLocale: string): KeyComments {
  const source = new CommentSource(content);
  if (!source.valid) return {};
  const wrapped = isMap(source.doc.contents) && isMap(source.doc.get(sourceLocale, true));
  return commentsBelow(source, subtree(source, wrapped ? [sourceLocale] : []));
}

function commentsBelow(source: CommentSource, root: YAMLMap | null): KeyComments {
  if (!root) return {};

  const comments: KeyComments = {};
  const add = (name: string, own: string | undefined, parents: string[]): void => {
    if (own === undefined && parents.length === 0) return;
    comments[name] = own === undefined ? { parents } : { own, parents };
  };
  const ownComment = (pair: Pair): string | undefined => {
    const key = pair.key;
    if (!isScalar(key) || !key.range) return undefined;
    return joinComments(source.commentAbove(key.range[0]), source.inlineComment(pair));
  };

  const walk = (map: YAMLMap, prefix: string, parents: string[]): void => {
    for (const pair of map.items) {
      if (!isScalar(pair.key)) continue;
      const name = prefix ? `${prefix}.${pair.key.value}` : String(pair.key.value);
      const own = ownComment(pair);
      const value = pair.value;

      if (isMap(value) && isPluralGroup(value)) {
        for (const form of value.items) {
          if (!isScalar(form.key)) continue;
          add(`${name}.${form.key.value}`, ownComment(form) ?? own, parents);
        }
      } else if (isMap(value)) {
        walk(value, name, own === undefined ? parents : [...parents, own]);
      } else {
        add(name, own, parents);
      }
    }
  };

  walk(root, '', []);
  return comments;
}
