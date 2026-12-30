import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { findInvisibleChars } from '../scripts/check-invisible-chars.mjs';

// 見えない文字をこのファイルに直書きすると検査自身に落とされるので、\u 表記で書く。

describe('findInvisibleChars', () => {
  it.each([
    ['異体字補助', 'a\u{E0100}b'],
    ['異体字補助の終わり', 'a\u{E01EF}b'],
    ['タグ文字', 'a\u{E0041}b'],
    ['異体字セレクターの連続', 'a\uFE00\uFE0Fb'],
    ['絵文字の後の異体字セレクターの連続', '\u2764\uFE0F\uFE01'],
    ['双方向の上書き', 'a\u202Eb'],
    ['双方向の分離', 'a\u2066b\u2069'],
    ['向きの印', 'a\u200Fb'],
  ])('%s を見つける', (_name, text) => {
    expect(findInvisibleChars(text)).not.toEqual([]);
  });

  it.each([
    ['絵文字の直後の U+FE0F 1 個', '\u2764\uFE0F 1\uFE0F\u20E3'],
    ['絵文字をつなぐ並び', '\u2764\uFE0F\u200D\u{1F525}'],
    ['ふつうの日本語', '見えない文字は無い。'],
    ['\\u 表記', String.raw`/[\u202a-\u202e]/`],
  ])('%s は通す', (_name, text) => {
    expect(findInvisibleChars(text)).toEqual([]);
  });

  it('続く文字は 1 件にまとめ、行と符号位置だけを返す', () => {
    expect(findInvisibleChars('1\n2\u{E0100}\u{E0101}\u{E0102}\n')).toEqual([
      { line: 2, first: 'U+E0100', count: 3 },
    ]);
  });
});

describe('CLI', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });

  function run(files: Record<string, string | Buffer>) {
    const dir = mkdtempSync(join(tmpdir(), 'invisible-chars-'));
    dirs.push(dir);
    spawnSync('git', ['init', '-q'], { cwd: dir });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    spawnSync('git', ['add', '-A'], { cwd: dir });
    return spawnSync(
      process.execPath,
      [join(import.meta.dirname, '../scripts/check-invisible-chars.mjs')],
      { cwd: dir, encoding: 'utf8' },
    );
  }

  it('見えない文字の入ったファイルがあれば場所を出して落ちる', () => {
    const result = run({
      'ok.ts': 'export {};\n',
      '日本語.ts': '\nconst s = `\u{E0100}\u{E0101}`;\n',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('日本語.ts:2: U+E0100');
    expect(findInvisibleChars(result.stderr)).toEqual([]);
  });

  it('NUL を混ぜてバイナリに見せたコードも落とす', () => {
    expect(run({ 'a.js': "// \0\nlet s = '\u{E0100}';\n" }).status).toBe(1);
  });

  it('拡張子の無い hook に NUL を混ぜても、UTF-16 で保存しても落とす', () => {
    expect(run({ 'pre-commit': '#!/bin/sh\n# \0\n# \u{E0100}\n' }).status).toBe(1);
    const utf16 = Buffer.from('\uFEFF<p>\u{E0100}</p>', 'utf16le');
    expect(run({ 'le.html': utf16 }).status).toBe(1);
    expect(run({ 'be.html': Buffer.from(utf16).swap16() }).status).toBe(1);
  });

  it('画像などのバイナリは見ず、見えない文字が無ければ通る', () => {
    const result = run({
      'ok.ts': 'export {};\n',
      'a.png': Buffer.from('\0\u202E'),
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});
