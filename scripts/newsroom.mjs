#!/usr/bin/env node
// Hub の AI 記者の道具（オーナー決定 2026-12-09、docs/DECISIONS.md）。Markdown のファイルを本番に公開し、URL を出す。
// 人の承認・ブラウザのログインを挟まない。書けるのは AI 記者（公開名「Hub の AI 記者」）の記事だけ（worker/newsroom.ts）。
//
//   node scripts/newsroom.mjs publish --body-file post.md [--title "題"] [--summary "概要"] [--tags a,b,c] [--audience "…"]
//       下書きを作って、そのまま公開する。標準出力は公開した記事の URL の 1 行だけ。
//       ファイルの先頭の「# 見出し」は本文から外し、--title が無ければそれを題にする。--summary が無ければ最初の段落から作る。
//   node scripts/newsroom.mjs draft --body-file post.md [--title "題"]     下書きだけ作る（id を出す）
//   node scripts/newsroom.mjs publish --id <下書きID> [--summary …] [--tags …]   作った下書きを公開する
//   node scripts/newsroom.mjs update --id <下書きID> --body-file post.md [--title "題"]
//       未公開なら下書きを直す。公開中なら公開したまま直す（概要・タグは引き継ぐ）。
//   node scripts/newsroom.mjs get --id <下書きID>       下書きを JSON で出す
//   node scripts/newsroom.mjs delete --id <下書きID>    未公開の下書きを消す（公開した記事は消せない）
//   node scripts/newsroom.mjs list                      下書き・公開済みの一覧と、24時間の公開数・上限
//   node scripts/newsroom.mjs setup-key                 鍵を作り直す（キーチェーンと本番の secret を入れ替える）
//   node scripts/newsroom.mjs login [--headed] [--port 9333] [--open /drafts]
//       AI 記者として本番の画面にログインしたブラウザ（Playwright の Chromium）を開き、終わるまで待つ。
//       ほかの道具は chromium.connectOverCDP('http://127.0.0.1:9333') の contexts()[0] で同じ画面を操作できる。
//       セッションは1時間で切れ、記事の下書きの口でしか使えない。Ctrl-C か1時間で、失効させてブラウザを閉じる。
//   node scripts/newsroom.mjs logout                    AI 記者のブラウザのセッションを全部失効させる
//   node scripts/newsroom.mjs chat --id <下書きID> --prompt "本人の発言" --reply "AI の返事" [--turn-file turn.json] [--agent "Claude Code"] [--parent <節ID>]
//       画面から送られた頼みに答えるときは --prompt の代わりに --request <頼みID>（wait で受け取ったもの）。
//   node scripts/newsroom.mjs wait --id <下書きID> [--agent "Claude Code"]
//       書くセッションを待ち受ける（最長 40 秒。画面に「待ち受け中」と出る）。頼みが来たら {"id","prompt","parentId"} の 1 行、来なければ null。
//       「AI と話して書く」の会話に、自分の AI の 1 往復（と記事への提案）を足す。MCP の add_writing_turn と同じ文。
//       turn.json は {"title","tags","sections":[{"heading","body"}]} の提案（任意）。開いている画面に数秒で出る。
//
// 鍵：macOS のキーチェーン（サービス名 kobe-student-hub-newsroom、アカウント名 newsroom）。環境変数 KSH_NEWSROOM_KEY でも渡せる。
// 本番の Worker には鍵の SHA-256 だけを secret NEWSROOM_KEY_SHA256 として置く。鍵の値は表示もログもしない。
// 宛先：--origin か KSH_NEWSROOM_ORIGIN（既定 https://hub.junhat6.com）。
// 終了コード：0 成功／1 失敗（理由は標準エラーに 1 行）／2 引数の誤り／3 鍵が無い。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const KEYCHAIN_SERVICE = 'kobe-student-hub-newsroom';
export const KEYCHAIN_ACCOUNT = 'newsroom';
const DEFAULT_ORIGIN = 'https://hub.junhat6.com';

const fail = (message, code = 1) => {
  console.error(`[newsroom] ${message}`);
  process.exit(code);
};

export function allowedOrigin(origin) {
  if (origin === DEFAULT_ORIGIN) return true;
  try {
    const url = new URL(origin);
    return (
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(url.hostname) &&
      url.origin === origin
    );
  } catch {
    return false;
  }
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) throw new Error(`引数が読めません: ${arg}`);
    const name = arg.slice(2);
    if (name === 'help' || name === 'headed') {
      options[name] = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--'))
      throw new Error(`--${name} に値がありません`);
    options[name] = value;
    i++;
  }
  return { command, options };
}

/** 先頭の「# 見出し」を題として取り出す（--title が無いとき）。 */
export function splitTitle(markdown) {
  const text = markdown.replace(/^﻿/, '');
  const match = /^#[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { title: null, body: text };
  return { title: match[1].trim(), body: text.slice(match[0].length).replace(/^\s*\n/, '') };
}

/** 最初の段落（見出し・コード・リスト・引用・囲み以外）から、300文字以内の概要を作る。 */
export function summaryFrom(body) {
  let inFence = false;
  for (const block of body.split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    for (const line of lines) if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const first = lines[0].trim();
    if (inFence || !first || /^(#|```|~~~|:::|>|[-*+] |\d+\. |\||!\[|<)/.test(first)) continue;
    const plain = lines
      .join(' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*_]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) continue;
    const chars = Array.from(plain);
    return chars.length <= 120 ? plain : chars.slice(0, 119).join('') + '…';
  }
  return null;
}

export const parseTags = (value) =>
  value === undefined
    ? []
    : [
        ...new Set(
          value
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        ),
      ];

function readKey() {
  if (process.env.KSH_NEWSROOM_KEY) return process.env.KSH_NEWSROOM_KEY;
  if (process.platform !== 'darwin') return null;
  const r = spawnSync(
    'security',
    ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return r.status === 0 ? r.stdout.trim() : null;
}

async function api(origin, key, method, path, body) {
  const response = await fetch(origin + '/api/newsroom/articles' + path, {
    method,
    // 鍵をリダイレクト先に持ち出さない（fetch の実装の挙動に頼らない）。
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + key,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON answers (an edge error page) are reported by status only.
  }
  if (!response.ok) {
    const reason = json?.error ?? 'http_' + response.status;
    const message = json?.message ? `: ${json.message}` : '';
    throw new Error(`${method} ${path || '/'} → ${response.status} ${reason}${message}`);
  }
  return json;
}

function readMarkdown(options) {
  if (!options['body-file'])
    throw new Error('--body-file に Markdown のファイルを指定してください');
  const { title, body } = splitTitle(readFileSync(options['body-file'], 'utf8'));
  const finalTitle = options.title ?? title;
  if (!finalTitle) throw new Error('--title を付けるか、ファイルの先頭を「# 題」にしてください');
  return { title: finalTitle, body };
}

function publicFields(options, body) {
  const summary = options.summary ?? (body ? summaryFrom(body) : null);
  if (!summary) throw new Error('--summary を付けてください（本文から概要を作れませんでした）');
  const fields = { summary, tags: parseTags(options.tags) };
  for (const key of ['audience', 'prerequisite', 'outcome'])
    if (options[key]) fields[key] = options[key];
  if (options.minutes) fields.minutes = Number(options.minutes);
  return fields;
}

function setupKey() {
  if (process.platform !== 'darwin') fail('setup-key は macOS のキーチェーンを使います', 2);
  const key = 'ksh_nr_' + randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(key).digest('hex');
  // 本番の secret を先に入れ替え、通ったらキーチェーンを上書きする。secret put が失敗すれば古い組のまま。
  // secret put の後でキーチェーンへの保存が失敗したときは、古い鍵はもう通らないので setup-key をやり直す。
  const config = spawnSync('node', ['scripts/production-wrangler.mjs'], { encoding: 'utf8' });
  if (config.status !== 0)
    fail('本番の wrangler 設定を作れません（~/.config/kobe-student-hub/production.json）', 3);
  const put = spawnSync(
    'npx',
    ['wrangler', 'secret', 'put', 'NEWSROOM_KEY_SHA256', '--config', config.stdout.trim()],
    {
      input: hash,
      encoding: 'utf8',
      stdio: ['pipe', 'ignore', 'pipe'],
      env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
    },
  );
  if (put.status !== 0) fail('wrangler secret put に失敗しました（鍵は変えていません）');
  // 値をコマンドライン引数（ps で見える）に置かないよう、security の対話モードに標準入力で渡す。
  const save = spawnSync('security', ['-i'], {
    input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -l "Kobe Student Hub newsroom key" -w ${key}\n`,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (save.status !== 0)
    fail('キーチェーンに保存できませんでした。もう一度 setup-key を実行してください');
  console.log(
    `鍵を作り直しました（キーチェーン: ${KEYCHAIN_SERVICE} / ${KEYCHAIN_ACCOUNT}、本番 secret: NEWSROOM_KEY_SHA256）`,
  );
}

async function sessionRequest(origin, key, method) {
  const response = await fetch(origin + '/api/newsroom/session', {
    method,
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key },
  });
  const json = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${method} /session → ${response.status} ${json?.error ?? ''}`);
  return json;
}

/**
 * AI 記者のブラウザ。鍵は Node 側の要求（context.request）にだけ載せ、ページには渡さない。Cookie は応答の
 * Set-Cookie でブラウザの Cookie の箱に入るだけで、表示もファイルへの保存もしない（Max-Age の無い Cookie なので
 * プロフィールのファイルにも書かれない）。終わるとき（Ctrl-C・期限・ブラウザを閉じた）に失効させて片付ける。
 */
async function login(origin, key, options) {
  const port = Number(options.port ?? 9333);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('--port は 1024〜65535', 2);
  const open = options.open ?? '/drafts';
  if (!open.startsWith('/') || open.startsWith('//')) fail('--open は / で始まるパス', 2);
  let chromium;
  try {
    ({ chromium } = await import('@playwright/test'));
  } catch {
    fail('playwright がありません（npm ci と npx playwright install chromium）', 1);
  }
  const dir = mkdtempSync(join(tmpdir(), 'ksh-newsroom-browser-'));
  const context = await chromium.launchPersistentContext(dir, {
    headless: !options.headed,
    viewport: { width: 1280, height: 900 },
    args: [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'],
  });
  let closing = false;
  const close = async (reason) => {
    if (closing) return;
    closing = true;
    try {
      await sessionRequest(origin, key, 'DELETE');
    } catch (e) {
      console.error(`[newsroom] 失効に失敗しました（1時間で切れます）: ${e.message}`);
    }
    await context.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    console.error(`[newsroom] ${reason}。セッションを失効させ、ブラウザを閉じました`);
    process.exit(0);
  };
  try {
    const response = await context.request.post(origin + '/api/newsroom/session', {
      headers: { Authorization: 'Bearer ' + key },
      maxRedirects: 0,
    });
    const body = await response.json().catch(() => null);
    if (response.status() !== 201 || typeof body?.expiresAt !== 'number')
      throw new Error(`POST /session → ${response.status()} ${body?.error ?? ''}`);
    const check = await context.request.get(origin + '/api/private/session', { maxRedirects: 0 });
    if (check.status() !== 200) throw new Error(`ログインを確かめられません（${check.status()}）`);
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(origin + open);
    const until = new Date(body.expiresAt);
    console.log(
      `ログインしました（Hub の AI 記者。${until.toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' })} まで）`,
    );
    console.log(`CDP: http://127.0.0.1:${port}`);
    setTimeout(() => close('1時間たちました'), Math.max(0, body.expiresAt - Date.now()));
  } catch (e) {
    await context.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    fail(e instanceof Error ? e.message : String(e));
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.on(signal, () => close('止めました'));
  context.on('close', () => close('ブラウザが閉じられました'));
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (e) {
    fail(e.message, 2);
  }
  const { command, options } = parsed;
  if (!command || options.help || command === 'help') {
    console.log(
      readFileSync(new URL(import.meta.url), 'utf8')
        .split('\n')
        .slice(1, 28)
        .map((l) => l.replace(/^\/\/ ?/, ''))
        .join('\n'),
    );
    return;
  }
  if (command === 'setup-key') return setupKey();
  const origin = (options.origin ?? process.env.KSH_NEWSROOM_ORIGIN ?? DEFAULT_ORIGIN).replace(
    /\/$/,
    '',
  );
  // 鍵は公開の権限そのものなので、本番か手元の開発サーバーにしか送らない。
  if (!allowedOrigin(origin))
    fail(`宛先は ${DEFAULT_ORIGIN} か http://localhost / 127.0.0.1 だけです`, 2);
  const key = readKey();
  if (!key)
    fail(
      `鍵がありません（キーチェーン ${KEYCHAIN_SERVICE} / ${KEYCHAIN_ACCOUNT}、または KSH_NEWSROOM_KEY）`,
      3,
    );
  const needId = () => {
    if (!options.id || !/^[0-9a-f-]{36}$/.test(options.id))
      throw new Error('--id に下書きの ID を指定してください');
    return options.id;
  };
  switch (command) {
    case 'login':
      return login(origin, key, options);
    case 'logout': {
      const { revoked } = await sessionRequest(origin, key, 'DELETE');
      console.log(`失効させました（${revoked} 件）`);
      return;
    }
    case 'list':
      console.log(JSON.stringify(await api(origin, key, 'GET', ''), null, 2));
      return;
    case 'get':
      console.log(JSON.stringify(await api(origin, key, 'GET', '/' + needId()), null, 2));
      return;
    case 'draft': {
      const { title, body } = readMarkdown(options);
      const draft = await api(origin, key, 'POST', '', { title, body });
      console.log(draft.id);
      return;
    }
    case 'publish': {
      let id = options.id;
      let version;
      let body;
      if (id) {
        const draft = await api(origin, key, 'GET', '/' + needId());
        version = draft.version;
        body = draft.body;
      } else {
        const md = readMarkdown(options);
        const fields = publicFields(options, md.body); // 下書きを作る前に検査する
        const draft = await api(origin, key, 'POST', '', { title: md.title, body: md.body });
        id = draft.id;
        version = draft.version;
        body = md.body;
        try {
          const published = await api(origin, key, 'POST', `/${id}/publish`, {
            expectedVersion: version,
            ...fields,
          });
          console.log(published.articleUrl);
          return;
        } catch (e) {
          throw new Error(
            `${e.message}（下書き ${id} は残っています。直して publish --id で公開するか、delete --id で消してください）`,
          );
        }
      }
      const published = await api(origin, key, 'POST', `/${id}/publish`, {
        expectedVersion: version,
        ...publicFields(options, body),
      });
      console.log(published.articleUrl);
      return;
    }
    case 'update': {
      const id = needId();
      const { title, body } = readMarkdown(options);
      const current = await api(origin, key, 'GET', '/' + id);
      if (current.articleUrl) {
        const revised = await api(origin, key, 'POST', `/${id}/revise`, {
          title,
          body,
          expectedVersion: current.version,
        });
        console.log(revised.articleUrl);
      } else {
        const draft = await api(origin, key, 'PUT', '/' + id, {
          title,
          body,
          expectedVersion: current.version,
        });
        console.log(draft.id);
      }
      return;
    }
    case 'wait': {
      // 書くセッションの待ち受け（MCP の wait_for_writing_request と同じ）。頼みが来たら JSON の 1 行、来なければ null。
      const id = needId();
      const waited = await api(origin, key, 'POST', `/${id}/wait`, {
        ...(options.agent ? { agent: options.agent } : {}),
      });
      console.log(JSON.stringify(waited.request));
      return;
    }
    case 'chat': {
      const id = needId();
      if ((!options.prompt && !options.request) || !options.reply)
        throw new Error('--prompt（頼みへの答えなら --request）と --reply を指定してください');
      const proposal = options['turn-file']
        ? JSON.parse(readFileSync(options['turn-file'], 'utf8'))
        : {};
      const turn = await api(origin, key, 'POST', `/${id}/chat`, {
        ...(options.prompt ? { prompt: options.prompt } : {}),
        ...(options.request ? { requestId: options.request } : {}),
        reply: options.reply,
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.parent ? { parentId: options.parent } : {}),
        ...proposal,
      });
      console.log(turn.turn.id);
      return;
    }
    case 'delete': {
      const id = needId();
      const current = await api(origin, key, 'GET', '/' + id);
      await api(origin, key, 'DELETE', '/' + id, { expectedVersion: current.version });
      console.log('deleted ' + id);
      return;
    }
    default:
      fail(
        `知らないコマンドです: ${command}（publish / draft / update / get / delete / chat / wait / list / login / logout / setup-key）`,
        2,
      );
  }
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
