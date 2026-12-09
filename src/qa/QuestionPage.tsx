import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Menu } from '@base-ui/react/menu';
import { createQaClient } from './qa-client';
import QaAiChooser from './QaAiChooser';
import { failureText } from './QuestionEditor';
import { usePublicRead, ReadFailure, ReadMissing } from '../community/public-read';
import Comments, { ReportDialog } from '../community/Comments';
import MarkdownRenderer from '../MarkdownRenderer';
import AiDisclosureMark from '../shared/AiDisclosureMark';
import { useViewer } from '../shell/viewer';
import Icon from '../shared/Icon';
import { AuthorAvatar } from '../shared/public-avatars';
import { NoticeTime } from '../shared/PublicTime';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import {
  QA_BODY_MAX,
  type OwnAnswerDraft,
  type PublicAnswer,
  type PublicQuestion,
  type QaAuthor,
  type ViewerQuestion,
} from '../qa-types';
import type { AiDisclosureLevel } from '../shared/ai-disclosure';
import '../community/report-menu.css';
import '../community/article.css';
import './qa.css';

function Byline({ author, at, label }: { author: QaAuthor; at: number; label: string }) {
  return (
    <p className="qa-byline">
      <AuthorAvatar id={author.id} initials={author.initials} className="qa-avatar" size={24} />
      <Link to={`/students/${author.id}`}>{author.name}</Link>
      <span className="qa-muted">
        {author.department} · {author.year}
      </span>
      <span className="qa-muted">
        <NoticeTime at={at} /> {label}
      </span>
    </p>
  );
}

/** 「…」の中のまれな操作（直す・消す・通報）。 */
function MoreMenu({
  label,
  items,
}: {
  label: string;
  items: { key: string; icon: 'pencil' | 'trash' | 'flag'; text: string; run: () => void }[];
}) {
  if (!items.length) return null;
  return (
    <Menu.Root>
      <Menu.Trigger className="comment-icon-button" aria-label={label}>
        <Icon name="more" size={18} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="menu-positioner">
          <Menu.Popup className="menu-popup report-menu-popup">
            {items.map((item) => (
              <Menu.Item key={item.key} className="menu-item report-menu-item" onClick={item.run}>
                <Icon name={item.icon} size={18} />
                {item.text}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** 回答の本文を書く・直す。新しい回答は下書きを作ってすぐ公開し、MCP の下書きはここで直して公開する。 */
function AnswerForm({
  initial,
  submitLabel,
  onSubmit,
  onCancel,
  cancelLabel = 'やめる',
}: {
  initial: { body: string; aiLevel: AiDisclosureLevel };
  submitLabel: string;
  cancelLabel?: string;
  onSubmit: (body: string, aiLevel: AiDisclosureLevel) => Promise<string | null>;
  onCancel?: () => void;
}) {
  const [body, setBody] = useState(initial.body);
  const [aiLevel, setAiLevel] = useState(initial.aiLevel);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !body.trim()) return;
    setBusy(true);
    setError(null);
    const failure = await onSubmit(body.trim(), aiLevel);
    setBusy(false);
    if (failure) setError(failure);
  }
  return (
    <form className="qa-answer-form" onSubmit={submit}>
      <textarea
        aria-label="回答（Markdown）"
        placeholder="回答を書く（Markdown）"
        value={body}
        rows={8}
        maxLength={QA_BODY_MAX}
        onChange={(e) => setBody(e.target.value)}
      />
      <QaAiChooser name="answer-ai" value={aiLevel} onChange={setAiLevel} disabled={busy} />
      <div className="qa-editor-actions">
        {onCancel && (
          <button type="button" className="qa-secondary" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
        )}
        <button type="submit" className="qa-primary" disabled={busy || !body.trim()}>
          {submitLabel}
        </button>
      </div>
      {error && (
        <p className="qa-message is-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function AnswerItem({
  answer,
  question,
  view,
  csrf,
  onChanged,
  onNotice,
}: {
  answer: PublicAnswer;
  question: PublicQuestion;
  view: ViewerQuestion | null;
  csrf: string | null;
  onChanged: () => void;
  onNotice: (text: string) => void;
}) {
  const client = useMemo(() => createQaClient(), []);
  const mine = view?.myAnswerId === answer.id;
  const [score, setScore] = useState(answer.score);
  const [vote, setVote] = useState<1 | -1 | 0>(view?.votes[answer.id] ?? 0);
  const [reporting, setReporting] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => setScore(answer.score), [answer.score]);
  useEffect(() => setVote(view?.votes[answer.id] ?? 0), [view, answer.id]);
  const canVote = !!csrf && !!view && !mine;
  async function cast(next: 1 | -1) {
    if (!csrf || !canVote) return;
    const value = vote === next ? 0 : next;
    try {
      const result = await client.vote(csrf, answer.id, value);
      setScore(result.score);
      setVote(result.mine);
    } catch (error) {
      onNotice(failureText(error));
    }
  }
  async function accept() {
    if (!csrf) return;
    try {
      await client.accept(csrf, question.id, answer.accepted ? null : answer.id);
      onChanged();
    } catch (error) {
      onNotice(failureText(error));
    }
  }
  const reported = !!view?.reported.answers.includes(answer.id);
  const menu = [
    ...(mine
      ? [
          { key: 'edit', icon: 'pencil' as const, text: '直す', run: () => setEditing(true) },
          {
            key: 'delete',
            icon: 'trash' as const,
            text: '削除する',
            run: async () => {
              if (!csrf || !window.confirm('この回答を削除しますか？')) return;
              try {
                await client.removeAnswer(csrf, answer.id);
                onNotice('回答を削除しました。');
                onChanged();
              } catch (error) {
                onNotice(failureText(error));
              }
            },
          },
        ]
      : view && csrf && !reported
        ? [
            {
              key: 'report',
              icon: 'flag' as const,
              text: '通報する',
              run: () => setReporting(true),
            },
          ]
        : []),
  ];
  return (
    <li
      id={`answer-${answer.id}`}
      className={'qa-answer' + (answer.accepted ? ' is-accepted' : '')}
    >
      <div className="qa-vote" role="group" aria-label="この回答への投票">
        <button
          type="button"
          className="qa-vote-button"
          aria-label="役に立つ"
          aria-pressed={vote === 1}
          disabled={!canVote}
          title={
            !csrf ? 'ログインすると投票できます' : mine ? '自分の回答には投票できません' : undefined
          }
          onClick={() => void cast(1)}
        >
          <Icon name="voteUp" size={22} />
        </button>
        <b className="qa-score" aria-label={`投票の合計 ${score}`}>
          {score}
        </b>
        <button
          type="button"
          className="qa-vote-button"
          aria-label="役に立たない"
          aria-pressed={vote === -1}
          disabled={!canVote}
          onClick={() => void cast(-1)}
        >
          <Icon name="voteDown" size={22} />
        </button>
      </div>
      <div className="qa-answer-main">
        {answer.accepted && (
          <p className="qa-accepted">
            <Icon name="check" size={16} />
            ベストアンサー
          </p>
        )}
        <AiDisclosureMark level={answer.ai} />
        {editing && csrf ? (
          <EditAnswer
            answerId={answer.id}
            csrf={csrf}
            onDone={() => {
              setEditing(false);
              onChanged();
            }}
          />
        ) : (
          <div className="prose qa-prose">
            <MarkdownRenderer body={answer.body} figures={false} />
          </div>
        )}
        <div className="qa-answer-foot">
          <Byline author={answer.author} at={answer.publishedAt} label="回答" />
          <div className="qa-answer-actions">
            {view?.owner && csrf && (
              <button
                type="button"
                className={'qa-accept-button' + (answer.accepted ? ' is-on' : '')}
                aria-pressed={answer.accepted}
                onClick={() => void accept()}
              >
                <Icon name="check" size={16} />
                {answer.accepted ? 'ベストアンサーを外す' : 'ベストアンサーにする'}
              </button>
            )}
            {reported && (
              <span className="comment-reported" title="通報済み">
                <Icon name="flag" size={14} />
                <span className="sr-only">通報済み</span>
              </span>
            )}
            <MoreMenu label="この回答のその他の操作" items={menu} />
          </div>
        </div>
        <Comments
          key={`answer-comments-${answer.id}`}
          kind="answer"
          targetId={answer.id}
          compact
          label={`${answer.author.name}さんの回答へのコメント`}
        />
      </div>
      {reporting && (
        <ReportDialog
          open={reporting}
          onOpenChange={setReporting}
          title="回答の通報"
          onSend={async (reason) => {
            if (!csrf) return false;
            try {
              await client.report(csrf, 'answer', answer.id, reason);
              onNotice('通報を受け付けました。');
              onChanged();
              return true;
            } catch {
              return false;
            }
          }}
        />
      )}
    </li>
  );
}

/** 公開中の自分の回答を直す（公開したまま）。いまの版を本人用の一覧から読む。 */
function EditAnswer({
  answerId,
  csrf,
  onDone,
}: {
  answerId: string;
  csrf: string;
  onDone: () => void;
}) {
  const client = useMemo(() => createQaClient(), []);
  const [draft, setDraft] = useState<OwnAnswerDraft | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    client.own(controller.signal).then(
      (own) => {
        const found = own.answers.find((a) => a.id === answerId) ?? null;
        if (found) setDraft(found);
        else setFailed(true);
      },
      () => !controller.signal.aborted && setFailed(true),
    );
    return () => controller.abort();
  }, [client, answerId]);
  if (failed) return <p role="alert">読み込めませんでした。</p>;
  if (!draft) return <LoadingSkeleton shape="cards" label="" announce={false} />;
  return (
    <AnswerForm
      initial={draft}
      submitLabel="保存する"
      onCancel={onDone}
      onSubmit={async (body, aiLevel) => {
        try {
          await client.updateAnswer(csrf, draft.id, body, aiLevel, draft.version);
          onDone();
          return null;
        } catch (error) {
          return failureText(error);
        }
      }}
    />
  );
}

/** 質問のページ（/questions/:id）。上に質問、下に回答（ベストアンサーが先、あとは票の多い順）、最後に回答を書く欄。 */
export default function QuestionPage({ id }: { id: string }) {
  const client = useMemo(() => createQaClient(), []);
  const { viewer } = useViewer();
  const navigate = useNavigate();
  const { pathname, hash } = useLocation();
  const csrf = viewer.status === 'signed-in' ? viewer.csrfToken : null;
  const hasProfile = viewer.status === 'signed-in' && viewer.profile !== null;
  const [attempt, setAttempt] = useState(0);
  const read = useMemo(
    () => (signal: AbortSignal) => client.read(id, signal),
    // attempt re-reads after a write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, id, attempt],
  );
  const page = usePublicRead(`question:${id}:${attempt}`, read);
  const [view, setView] = useState<ViewerQuestion | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  useEffect(() => {
    if (!csrf) {
      setView(null);
      return;
    }
    const controller = new AbortController();
    client.viewer(id, controller.signal).then(
      (v) => setView(v),
      () => !controller.signal.aborted && setView(null),
    );
    return () => controller.abort();
  }, [client, id, csrf, attempt]);
  useEffect(() => {
    if (!page.value || !/^#answer-[0-9a-f-]{36}$/.test(hash)) return;
    document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'center' });
  }, [page.value, hash]);
  const changed = () => setAttempt((n) => n + 1);

  if (page.missing)
    return <ReadMissing subject="質問" back={{ to: '/questions', label: 'Q&A へ戻る' }} />;
  if (page.failed) return <ReadFailure subject="質問" retry={page.retry} />;
  const q = page.value;
  if (!q) return <LoadingSkeleton shape="detail" label="質問を読み込んでいます" />;

  const questionMenu = view?.owner
    ? [
        {
          key: 'edit',
          icon: 'pencil' as const,
          text: '直す',
          run: () => navigate(`/questions/${q.id}/edit`),
        },
        {
          key: 'delete',
          icon: 'trash' as const,
          text: '削除する',
          run: async () => {
            if (!csrf || !window.confirm('この質問を削除しますか？ついた回答も見えなくなります。'))
              return;
            try {
              await client.removeQuestion(csrf, q.id);
              navigate('/questions');
            } catch (error) {
              setNotice(failureText(error));
            }
          },
        },
      ]
    : view && csrf && !view.reported.question
      ? [{ key: 'report', icon: 'flag' as const, text: '通報する', run: () => setReporting(true) }]
      : [];

  const draft = view?.myDraft ?? null;
  return (
    <div className="shell qa-page">
      <article className="qa-question">
        <p className="qa-crumb">
          <Link to="/questions">
            <Icon name="question" size={16} /> Q&amp;A
          </Link>
        </p>
        <div className="qa-question-head">
          <h1>{q.title}</h1>
          <MoreMenu label="この質問のその他の操作" items={questionMenu} />
        </div>
        <AiDisclosureMark level={q.ai} />
        {q.tags.length > 0 && (
          <ul className="qa-tags" aria-label="タグ">
            {q.tags.map((tag) => (
              <li key={tag}>
                <Link to={`/questions?tag=${encodeURIComponent(tag)}`}># {tag}</Link>
              </li>
            ))}
          </ul>
        )}
        <Byline author={q.author} at={q.publishedAt} label="質問" />
        <div className="prose qa-prose">
          <MarkdownRenderer body={q.body} figures={false} />
        </div>
        <Comments
          key={`question-comments-${q.id}`}
          kind="question"
          targetId={q.id}
          compact
          level={2}
          label="質問へのコメント"
        />
      </article>
      {notice && (
        <p className="comment-notice" role="status">
          {notice}
        </p>
      )}
      <section className="qa-answers" aria-labelledby="qa-answers-heading">
        <h2 id="qa-answers-heading">
          回答 <span className="comments-count">{q.answers.length}</span>
        </h2>
        {q.answers.length > 0 && (
          <ol className="qa-answer-list">
            {q.answers.map((a) => (
              <AnswerItem
                key={a.id}
                answer={a}
                question={q}
                view={view}
                csrf={csrf}
                onChanged={changed}
                onNotice={setNotice}
              />
            ))}
          </ol>
        )}
      </section>
      <section className="qa-answer-compose" id="answer-form" aria-labelledby="qa-compose-heading">
        <h2 id="qa-compose-heading">
          {draft ? '回答の下書き' : view?.myAnswerId ? '回答しました' : '回答する'}
        </h2>
        {!csrf ? (
          viewer.status === 'loading' ? null : (
            <Link to="/login" state={{ returnTo: pathname }} className="comment-login">
              <Icon name="comment" size={16} />
              ログインして回答
            </Link>
          )
        ) : !hasProfile ? (
          <Link to="/account" state={{ returnTo: pathname }} className="comment-login">
            <Icon name="user" size={16} />
            プロフィールを作って回答
          </Link>
        ) : !view ? null : view.myAnswerId ? null : draft ? (
          <>
            {draft.byAgent && (
              <p className="qa-agent-note">
                <Icon name="sparkle" size={16} />
                AI エージェントが作った下書き
              </p>
            )}
            <AnswerForm
              key={draft.id + ':' + draft.version}
              initial={draft}
              submitLabel="公開する"
              cancelLabel="下書きを消す"
              onSubmit={async (body, aiLevel) => {
                try {
                  const saved =
                    body !== draft.body || aiLevel !== draft.aiLevel
                      ? await client.updateAnswer(csrf, draft.id, body, aiLevel, draft.version)
                      : draft;
                  await client.publishAnswer(csrf, saved.id, saved.version);
                  changed();
                  return null;
                } catch (error) {
                  return failureText(error);
                }
              }}
              onCancel={async () => {
                if (!window.confirm('この下書きを削除しますか？')) return;
                try {
                  await client.removeAnswer(csrf, draft.id);
                  changed();
                } catch (error) {
                  setNotice(failureText(error));
                }
              }}
            />
          </>
        ) : (
          <AnswerForm
            initial={{ body: '', aiLevel: 'none' }}
            submitLabel="回答する"
            onSubmit={async (body, aiLevel) => {
              try {
                const created = await client.createAnswer(csrf, q.id, body, aiLevel);
                await client.publishAnswer(csrf, created.id, created.version);
                changed();
                return null;
              } catch (error) {
                return failureText(error);
              }
            }}
          />
        )}
      </section>
      {reporting && (
        <ReportDialog
          open={reporting}
          onOpenChange={setReporting}
          title="質問の通報"
          onSend={async (reason) => {
            if (!csrf) return false;
            try {
              await client.report(csrf, 'question', q.id, reason);
              setNotice('通報を受け付けました。');
              changed();
              return true;
            } catch {
              return false;
            }
          }}
        />
      )}
    </div>
  );
}
