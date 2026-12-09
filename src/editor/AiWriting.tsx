import { useEffect, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import Icon from '../shared/Icon';
import CopyButton from '../shared/CopyButton';
import { AI_ASSIST_LIMITS, type AiSuggestResult } from '../shared/ai-assist';
import { AiAssistError, type AiAssistAsk } from './ai-assist-client';
import './ai-writing.css';
import { withoutSvgBlocks } from '../shared/svg-figure';

/**
 * AI の書く手伝い（DECISIONS 2026-12-07）。どれも本人がボタンを押したときだけ AI に送る。
 * 結果はこの画面の中だけにあり、下書きに入れた後はいつもの自動保存で保存される。
 */
const SENT_NOTE =
  '入力した内容は AI（Cloudflare Workers AI）に送られます。入力そのものはサイトに保存されません。';
const failure = (error: unknown) =>
  error instanceof AiAssistError ? error.message : new AiAssistError('unavailable').message;
const leftNote = (n: number | null) => (n === null ? '' : `今日はあと ${n} 回使えます`);
const count = (v: string) => Array.from(v).length;

function useAbort() {
  const ref = useRef<AbortController | null>(null);
  useEffect(() => () => ref.current?.abort(), []);
  return () => {
    ref.current?.abort();
    ref.current = new AbortController();
    return ref.current.signal;
  };
}

/** 空の本文の上に出す「AI と書く」：メモから下書き／インタビューで書く。 */
export function AiDraftStarter({
  ask,
  disabled,
  onDraft,
}: {
  ask: AiAssistAsk;
  disabled: boolean;
  onDraft: (draft: { title: string; body: string }) => void;
}) {
  const [mode, setMode] = useState<'closed' | 'memo' | 'interview'>('closed');
  const [source, setSource] = useState('');
  const [memo, setMemo] = useState('');
  const [questions, setQuestions] = useState<string[]>([]);
  const [answers, setAnswers] = useState<string[]>([]);
  const [busy, setBusy] = useState<'' | 'draft' | 'questions'>('');
  const [problem, setProblem] = useState('');
  const [left, setLeft] = useState<number | null>(null);
  const signal = useAbort();
  const firstField = useRef<HTMLTextAreaElement>(null);
  const firstAnswer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (mode !== 'closed') firstField.current?.focus();
  }, [mode]);
  useEffect(() => {
    if (questions.length) firstAnswer.current?.focus();
  }, [questions]);
  async function run<T extends { remaining: number }>(
    kind: 'draft' | 'questions',
    work: (s: AbortSignal) => Promise<T>,
  ) {
    setBusy(kind);
    setProblem('');
    try {
      const value = await work(signal());
      setLeft(value.remaining);
      return value;
    } catch (error) {
      if (!(error instanceof DOMException)) setProblem(failure(error));
      return null;
    } finally {
      setBusy('');
    }
  }
  async function fromMemo() {
    const value = await run('draft', (s) => ask({ feature: 'draft', source }, s));
    if (value) onDraft(value);
  }
  async function interview() {
    const value = await run('questions', (s) => ask({ feature: 'interview', memo }, s));
    if (value) {
      setQuestions(value.questions);
      setAnswers(value.questions.map(() => ''));
    }
  }
  async function fromAnswers() {
    const value = await run('draft', (s) =>
      ask(
        {
          feature: 'interview-draft',
          memo,
          answers: questions.map((question, i) => ({ question, answer: answers[i] ?? '' })),
        },
        s,
      ),
    );
    if (value) onDraft(value);
  }
  const locked = disabled || busy !== '';
  if (mode === 'closed')
    return (
      <div className="ai-starter" role="group" aria-label="AI と書き始める">
        <span className="template-picker-label" aria-hidden="true">
          AI と書く
        </span>
        <Button
          className="template-chip ai-chip"
          disabled={disabled}
          onClick={() => setMode('memo')}
        >
          <Icon name="sparkle" size={14} />
          メモから下書き
        </Button>
        <Button
          className="template-chip ai-chip"
          disabled={disabled}
          onClick={() => setMode('interview')}
        >
          <Icon name="comment" size={14} />
          インタビューで書く
        </Button>
      </div>
    );
  const sourceOk = count(source.trim()) >= 10 && count(source) <= AI_ASSIST_LIMITS.source;
  const memoOk = count(memo.trim()) >= 2 && count(memo) <= AI_ASSIST_LIMITS.memo;
  const answered = answers.some((a) => a.trim());
  return (
    <section
      className="ai-panel"
      aria-label={mode === 'memo' ? 'メモから下書きを作る' : 'インタビューで書く'}
      aria-busy={busy !== ''}
    >
      <div className="ai-panel-head">
        <h3>
          <Icon name={mode === 'memo' ? 'sparkle' : 'comment'} size={16} />
          {mode === 'memo' ? 'メモから下書き' : 'インタビューで書く'}
        </h3>
        <Button
          className="ai-icon-button"
          aria-label="閉じる"
          disabled={busy !== ''}
          onClick={() => {
            setMode('closed');
            setProblem('');
          }}
        >
          <Icon name="close" size={16} />
        </Button>
      </div>
      {mode === 'memo' ? (
        <>
          <label className="sr-only" htmlFor="ai-source">
            メモ
          </label>
          <textarea
            id="ai-source"
            ref={firstField}
            className="ai-textarea"
            rows={6}
            value={source}
            disabled={locked}
            maxLength={AI_ASSIST_LIMITS.source * 2}
            placeholder={
              '箇条書きのメモ、エラーログ、GitHub の PR の URL など。\n雑なままで大丈夫です。'
            }
            onChange={(e) => setSource(e.target.value)}
          />
          <div className="ai-row">
            <small className={count(source) > AI_ASSIST_LIMITS.source ? 'ai-over' : undefined}>
              {count(source)}/{AI_ASSIST_LIMITS.source}
            </small>
            <Button
              className="editor-primary ai-go"
              disabled={locked || !sourceOk}
              onClick={() => void fromMemo()}
            >
              {busy === 'draft' ? '作成中…' : '下書きを作る'}
            </Button>
          </div>
        </>
      ) : (
        <>
          <label className="ai-label" htmlFor="ai-memo">
            何について書きますか？
          </label>
          <textarea
            id="ai-memo"
            ref={firstField}
            className="ai-textarea"
            rows={3}
            value={memo}
            disabled={locked || questions.length > 0}
            maxLength={AI_ASSIST_LIMITS.memo * 2}
            placeholder="例：学園祭で Unity のゲームを展示した"
            onChange={(e) => setMemo(e.target.value)}
          />
          {!questions.length ? (
            <div className="ai-row">
              <small />
              <Button
                className="editor-primary ai-go"
                disabled={locked || !memoOk}
                onClick={() => void interview()}
              >
                {busy === 'questions' ? '質問を作成中…' : '質問してもらう'}
              </Button>
            </div>
          ) : (
            <>
              <ol className="ai-questions">
                {questions.map((q, i) => (
                  <li key={i}>
                    <label htmlFor={'ai-answer-' + i}>{q}</label>
                    <textarea
                      id={'ai-answer-' + i}
                      ref={i === 0 ? firstAnswer : undefined}
                      className="ai-textarea"
                      rows={2}
                      value={answers[i] ?? ''}
                      disabled={locked}
                      maxLength={AI_ASSIST_LIMITS.answer}
                      onChange={(e) =>
                        setAnswers((all) => all.map((a, j) => (j === i ? e.target.value : a)))
                      }
                    />
                  </li>
                ))}
              </ol>
              <p className="ai-muted">答えにくい質問は、空欄のままで大丈夫です。</p>
              <div className="ai-row">
                <Button
                  className="editor-link-button"
                  disabled={locked}
                  onClick={() => {
                    setQuestions([]);
                    setAnswers([]);
                  }}
                >
                  テーマを書き直す
                </Button>
                <Button
                  className="editor-primary ai-go"
                  disabled={locked || !answered}
                  onClick={() => void fromAnswers()}
                >
                  {busy === 'draft' ? '作成中…' : '回答から下書きを作る'}
                </Button>
              </div>
            </>
          )}
        </>
      )}
      <p className="ai-muted ai-sent">{SENT_NOTE}</p>
      <p className="ai-muted" aria-live="polite">
        {busy === 'draft' ? '下書きを作っています。10〜20 秒ほどかかります。' : leftNote(left)}
      </p>
      {problem && (
        <p className="ai-problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

/** 公開の画面の「AI に提案してもらう」：タイトル案・概要・タグ・X に投稿する文。 */
export function AiSuggestPanel({
  ask,
  title,
  body,
  disabled,
  onTitle,
  onSummary,
  onTags,
}: {
  ask: AiAssistAsk;
  title: string;
  body: string;
  disabled: boolean;
  onTitle?: (title: string) => void;
  onSummary: (summary: string) => void;
  onTags: (tags: string[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<AiSuggestResult | null>(null);
  const [used, setUsed] = useState<Set<string>>(new Set());
  const signal = useAbort();
  const enough = count(body.trim()) >= 30;
  async function suggest() {
    setBusy(true);
    setProblem('');
    try {
      // 貼った SVG の図はタグの文字なので、AI には「（図）」だけ渡す。
      const clipped = Array.from(withoutSvgBlocks(body, '（図）'))
        .slice(0, AI_ASSIST_LIMITS.body)
        .join('');
      setResult(await ask({ feature: 'suggest', title, body: clipped }, signal()));
      setUsed(new Set());
    } catch (error) {
      if (!(error instanceof DOMException)) setProblem(failure(error));
    } finally {
      setBusy(false);
    }
  }
  const mark = (key: string) => setUsed((s) => new Set(s).add(key));
  return (
    <div className="ai-suggest" aria-busy={busy}>
      <div className="ai-row">
        <Button
          className="template-chip ai-chip"
          disabled={disabled || busy || !enough}
          onClick={() => void suggest()}
        >
          <Icon name="sparkle" size={14} />
          {busy ? '作成中…' : result ? '別の案を出す' : 'AI に提案してもらう'}
        </Button>
        {!enough && <small className="ai-muted">本文を書いて保存すると使えます</small>}
      </div>
      {problem && (
        <p className="ai-problem" role="alert">
          {problem}
        </p>
      )}
      {result && (
        <div className="ai-suggestions" aria-live="polite">
          {onTitle && result.titles.length > 0 && (
            <div className="ai-suggestion">
              <h4>タイトル案</h4>
              <ul>
                {result.titles.map((t) => (
                  <li key={t}>
                    <span>{t}</span>
                    <Button
                      className="ai-use"
                      aria-label={`タイトルを「${t}」にする`}
                      disabled={disabled || used.has('title:' + t)}
                      onClick={() => {
                        onTitle(t);
                        mark('title:' + t);
                      }}
                    >
                      {used.has('title:' + t) ? <Icon name="check" size={14} /> : '使う'}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {result.summary && (
            <div className="ai-suggestion">
              <h4>概要</h4>
              <p>{result.summary}</p>
              <Button
                className="ai-use"
                aria-label="この概要を入れる"
                disabled={disabled || used.has('summary')}
                onClick={() => {
                  onSummary(result.summary);
                  mark('summary');
                }}
              >
                {used.has('summary') ? <Icon name="check" size={14} /> : '使う'}
              </Button>
            </div>
          )}
          {result.tags.length > 0 && (
            <div className="ai-suggestion">
              <h4>タグ</h4>
              <p className="ai-tags">
                {result.tags.map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </p>
              <Button
                className="ai-use"
                aria-label="このタグを入れる"
                disabled={disabled || used.has('tags')}
                onClick={() => {
                  onTags(result.tags);
                  mark('tags');
                }}
              >
                {used.has('tags') ? <Icon name="check" size={14} /> : '使う'}
              </Button>
            </div>
          )}
          {result.share && (
            <div className="ai-suggestion">
              <h4>X 用の紹介文</h4>
              <p>{result.share}</p>
              <CopyButton text={() => result.share} label="紹介文をコピー" />
            </div>
          )}
          <p className="ai-muted">
            内容を確認して、合うものだけ使ってください。{leftNote(result.remaining)}
          </p>
        </div>
      )}
    </div>
  );
}
