import { isAlias, isMap, isScalar, isSeq, LineCounter, Scalar, parseDocument, type Document, type Pair, type YAMLMap } from 'yaml';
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

  commentStart(keyOffset: number): number {
    const range = this.commentLinesAbove(keyOffset);
    return range ? this.lineStart(range.start) : keyOffset;
  }

  keyComment(pair: Pair): string | undefined {
    const key = pair.key;
    if (!isScalar(key) || !key.range) return undefined;
    return joinComments(this.commentAbove(key.range[0]), this.inlineComment(pair, key.range[0], key.range[1]));
  }

  private commentAbove(keyOffset: number): string | undefined {
    const range = this.commentLinesAbove(keyOffset);
    return range ? commentText(this.lineTexts.slice(range.start, range.end)) : undefined;
  }

  // The comment after a key's value on the key's own line.
  private inlineComment(pair: Pair, keyStart: number, keyEnd: number): string | undefined {
    const line = this.lineOf(keyStart);
    const value = pair.value as { range?: [number, number, number] } | null;
    const blockScalar = isScalar(value) && (value.type === Scalar.BLOCK_LITERAL || value.type === Scalar.BLOCK_FOLDED);
    let from = keyEnd;
    if (value?.range && !blockScalar) {
      if (this.lineOf(value.range[1]) === line) {
        from = Math.max(from, value.range[1]);
      } else if (this.lineOf(value.range[0]) === line) {
        return undefined;
      }
    }
    let rest = this.lineTexts[line].slice(from - this.lineStart(line)).replace(/^\s*:?\s*/, '');
    if (blockScalar) rest = rest.replace(/^[|>][-+0-9]*\s*/, '');
    return rest.startsWith('#') ? commentText([rest]) : undefined;
  }

  // The comment-only lines directly above a key, up to a blank or any other line.
  private commentLinesAbove(keyOffset: number): LineRange | null {
    if (!this.startsOwnLine(keyOffset)) return null;
    const line = this.lineOf(keyOffset);
    let start = line;
    while (start > 0 && this.isCommentLine(start - 1)) start--;
    return start === line ? null : { start, end: line };
  }

  private startsOwnLine(offset: number): boolean {
    const line = this.lineOf(offset);
    return this.content.slice(this.lineStart(line), offset).trim() === '';
  }

  private lineOf(offset: number): number {
    return this.lineCounter.linePos(offset).line - 1;
  }

  private lineStart(line: number): number {
    return line === 0 ? 0 : this.lineCounter.lineStarts[line];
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
    } else if (isSeq(node)) {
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
  return (keyOffset) => (source.valid ? source.commentStart(keyOffset) : keyOffset);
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

/**
 * Reads key descriptions from the comments in a source YAML file. Keys are
 * named without the locale wrapper, if the file has one, so names match the payload.
 * Undefined when the file can't be read: an empty map would clear its descriptions.
 */
export function readSourceYamlComments(content: string, sourceLocale: string): KeyComments | undefined {
  const source = new CommentSource(content);
  if (!source.valid || !isMap(source.doc.contents)) return undefined;
  const localeMap = source.doc.get(sourceLocale, true);
  return commentsBelow(source, isMap(localeMap) ? localeMap : source.doc.contents);
}

function commentsBelow(source: CommentSource, root: YAMLMap): KeyComments {
  const comments: KeyComments = {};
  const add = (name: string, own: string | undefined, parents: string[]): void => {
    if (own === undefined && parents.length === 0) return;
    comments[name] = own === undefined ? { parents } : { own, parents };
  };

  const walk = (map: YAMLMap, prefix: string, parents: string[], visiting: Set<YAMLMap>): void => {
    if (visiting.has(map)) return;
    visiting.add(map);
    for (const pair of map.items) {
      if (!isScalar(pair.key)) continue;
      const name = prefix ? `${prefix}.${pair.key.value}` : String(pair.key.value);
      const own = source.keyComment(pair);
      const value = isAlias(pair.value) ? pair.value.resolve(source.doc) : pair.value;

      if (isMap(value) && isPluralGroup(value)) {
        for (const form of value.items) {
          if (!isScalar(form.key)) continue;
          add(`${name}.${form.key.value}`, source.keyComment(form) ?? own, parents);
        }
      } else if (isMap(value)) {
        walk(value, name, own === undefined ? parents : [...parents, own], visiting);
      } else {
        add(name, own, parents);
      }
    }
    visiting.delete(map);
  };

  walk(root, '', [], new Set());
  return comments;
}
