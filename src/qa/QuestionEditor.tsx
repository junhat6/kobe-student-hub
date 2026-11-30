import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { createQaClient, QaWriteError, type QaWriteFailure, type QuestionInput } from './qa-client';
import QaAiChooser from './QaAiChooser';
import { useViewer } from '../shell/viewer';
import Icon from '../shared/Icon';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import {
  QA_BODY_MAX,
  QA_TAG_MAX,
  QUESTION_TITLE_MAX,
  qaTags,
  type OwnQuestionDraft,
} from '../qa-types';
import type { AiDisclosureLevel } from '../shared/ai-disclosure';
import './qa.css';

export const QA_FAILURE_TEXT: Record<QaWriteFailure, string> = {
  limited: '少し時間をおいてから、もう一度押してください。',
  version_conflict: 'ほかの画面で先に直されています。読み込み直してください。',
  draft_limit: '下書きが多すぎます。使わない下書きを消してください。',
  profile_required: '公開するには、先に公開プロフィールを作ってください。',
  already_answered: 'この質問にはもう回答（または下書き）があります。',
  empty_body: '本文を書いてください。',
  'signed-out': 'ログインし直してください。',
  missing: '見つかりませんでした。',
  unavailable: '保存できませんでした。時間をおいてもう一度押してください。',
};
export const failureText = (error: unknown) =>
  QA_FAILURE_TEXT[error instanceof QaWriteError ? error.reason : 'unavailable'];

/** 「、」「,」・空白で区切ったタグ。5 つまで。 */
export function splitTags(text: string): string[] | null {
  const parts = text
    .split(/[、,，\s]+/u)
    .map((t) => t.replace(/^#/, '').trim())
    .filter(Boolean);
  return qaTags([...new Set(parts)]);
}

/**
 * 質問を書く（/questions/new）・直す（/questions/:id/edit）。下書きは本人だけのもので、公開は「公開する」を押したときだけ。
 * 型は Zenn・Qiita の投稿画面：題・本文（Markdown）・タグ・AI の利用。
 */
export default function QuestionEditor({ id }: { id?: string }) {
  const client = useMemo(() => createQaClient(), []);
  const { viewer } = useViewer();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const csrf = viewer.status === 'signed-in' ? viewer.csrfToken : null;
  const [draft, setDraft] = useState<OwnQuestionDraft | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [tagText, setTagText] = useState('');
  const [aiLevel, setAiLevel] = useState<AiDisclosureLevel>('none');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    if (!id || !csrf) return;
    const controller = new AbortController();
    client.ownQuestion(id, controller.signal).then(
      (value) => {
        setDraft(value);
        setTitle(value.title);
        setBody(value.body);
        setTagText(value.tags.join(' '));
        setAiLevel(value.aiLevel);
      },
      () => !controller.signal.aborted && setLoadFailed(true),
    );
    return () => controller.abort();
  }, [client, id, csrf]);

  if (viewer.status === 'loading') return <LoadingSkeleton shape="cards" label="" />;
  if (!csrf)
    return (
      <section className="shell qa-editor">
        <h1>質問する</h1>
        <Link to="/login" state={{ returnTo: pathname }} className="comment-login">
          <Icon name="user" size={16} />
          ログインして質問する
        </Link>
      </section>
    );
  if (id && loadFailed)
    return (
      <section className="shell qa-editor">
        <h1>質問を開けませんでした</h1>
        <Link to="/questions/mine">自分の Q&amp;A へ</Link>
      </section>
    );
  if (id && !draft) return <LoadingSkeleton shape="cards" label="質問を読み込んでいます" />;

  const tags = splitTags(tagText);
  const input = (): QuestionInput | null =>
    tags && title.trim() ? { title: title.trim(), body: body.trim(), tags, aiLevel } : null;
  const published = draft?.status === 'published';

  async function save(): Promise<OwnQuestionDraft | null> {
    const value = input();
    if (!value || !csrf) {
      setMessage({
        text: tags ? '題を書いてください。' : `タグは ${QA_TAG_MAX} つまでです。`,
        ok: false,
      });
      return null;
    }
    const saved = draft
      ? await client.updateQuestion(csrf, draft.id, value, draft.version)
      : await client.createQuestion(csrf, value);
    setDraft(saved);
    if (!draft) navigate(`/questions/${saved.id}/edit`, { replace: true });
    return saved;
  }
  async function run(action: 'save' | 'publish', event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const saved = await save();
      if (!saved) return;
      if (action === 'publish' && csrf) {
        await client.publishQuestion(csrf, saved.id, saved.version);
        navigate(`/questions/${saved.id}`);
        return;
      }
      setMessage({ text: published ? '保存しました。' : '下書きを保存しました。', ok: true });
    } catch (error) {
      setMessage({ text: failureText(error), ok: false });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="shell qa-editor">
      <h1>{published ? '質問を直す' : '質問する'}</h1>
      {draft?.byAgent && !published && (
        <p className="qa-agent-note">
          <Icon name="sparkle" size={16} />
          AI エージェントが作った下書き
        </p>
      )}
      <form onSubmit={(e) => run(published ? 'save' : 'publish', e)}>
        <label className="qa-field">
          <span>題</span>
          <input
            value={title}
            maxLength={QUESTION_TITLE_MAX}
            required
            placeholder="例：WSL で npm install が止まる"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="qa-field">
          <span>本文（Markdown）</span>
          <textarea
            value={body}
            rows={12}
            maxLength={QA_BODY_MAX}
            placeholder="試したこと・エラー文・環境"
            onChange={(e) => setBody(e.target.value)}
          />
        </label>
        <label className="qa-field">
          <span>タグ（{QA_TAG_MAX} つまで）</span>
          <input
            value={tagText}
            placeholder="例：WSL Node.js"
            aria-invalid={!tags}
            onChange={(e) => setTagText(e.target.value)}
          />
        </label>
        <QaAiChooser name="question-ai" value={aiLevel} onChange={setAiLevel} disabled={busy} />
        <div className="qa-editor-actions">
          {!published && (
            <button
              type="button"
              className="qa-secondary"
              disabled={busy}
              onClick={() => void run('save')}
            >
              下書き保存
            </button>
          )}
          <button type="submit" className="qa-primary" disabled={busy || !body.trim()}>
            {published ? '保存する' : '公開する'}
          </button>
        </div>
        <p
          className={'qa-message' + (message && !message.ok ? ' is-error' : '')}
          role={message && !message.ok ? 'alert' : 'status'}
        >
          {message?.text}
        </p>
      </form>
      {published && draft && <Link to={`/questions/${draft.id}`}>質問のページへ</Link>}
    </section>
  );
}
