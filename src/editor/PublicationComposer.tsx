import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import MarkdownRenderer from '../MarkdownRenderer';
import type { EditorDraft } from './draft-client';
import { createProfileClient, type PublicProfile } from './profile-client';
import {
  canonicalTags,
  checkedMetadata,
  createPublicationClient,
  matchesPublication,
  type PublicationAttempt,
  type PublicationReceipt,
} from './publication-client';
import './publication.css';
import { MEDIA_PER_DRAFT, referencedMediaIds } from '../shared/media';
import { hasVisibleCharacter } from '../project-input';
import MediaPublicationPreview from './MediaPublicationPreview';
import CardImageChooser from './CardImageChooser';
import AiDisclosureChooser from './AiDisclosureChooser';
import { publicPaths, type PublicSurface } from '../shared/public-paths';
import type { AgentArticleMetadata } from '../agent/article-format';
import { describeFindings, scanDraft } from '../shared/secret-scan';
import { findAiMemos } from './ai-memo';
import { findPhotoMarkers } from './photo-marker';
import Celebration from '../shared/Celebration';
import PublishCheer from '../shared/PublishCheer';
import { rememberedTopic } from '../shared/writing-prompts';
import TagInput from './TagInput';
import { AiSuggestPanel } from './AiWriting';
import type { AiAssistAsk } from './ai-assist-client';
import { createPublicDiscoveryClient } from './public-discovery-client';
interface Props {
  surface?: PublicSurface;
  fetcher?: typeof fetch;
  draft: EditorDraft;
  csrfToken: string;
  dirty: boolean;
  parentBusy: boolean;
  canStart: () => boolean;
  onPending: (value: boolean, mutating?: boolean) => void;
  onUnsavedPreparation: (value: boolean, uncertain?: boolean) => void;
  /** Reader-facing fields an AI agent wrote for this draft; applied only when the author asks. */
  suggested?: AgentArticleMetadata | null;
  /** Called once the author put the suggestion into the fields (it then counts as unsaved). */
  onSuggestionUsed?: () => void;
  /** The suggestion exists only in this page (a pasted file), so leaving loses it. */
  suggestionVolatile?: boolean;
  /** Bumped by the editor's 「公開する」 button: open this panel and move the reader to it. */
  openRequest?: number;
  /** Called after the reader closes the panel, so focus can return to the opener. */
  onClosed?: () => void;
  /** #285: shown before the first publication when an agent attached the draft to a project. */
  projectNotice?: React.ReactNode;
  /** AI suggestions of titles, summary, tags and a post for X (DECISIONS 2026-12-07); only when pressed. */
  aiAsk?: AiAssistAsk;
  /** Puts a suggested title into the editor (it is then saved by the usual autosave). */
  onAiTitle?: (title: string) => void;
  /** Changes when the editor set the 「AI による生成」 level itself, so the chooser reads it again. */
  disclosureRevision?: number;
  /** Tags the conversation gathered (AI と話して書く): put into an empty tag field when the panel opens. */
  presetTags?: string[];
}
class SavedPreviewBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p>保存済み本文のプレビューを表示できませんでした。手元の編集は残っています。</p>
    ) : (
      this.props.children
    );
  }
}
const empty = { summary: '', tags: '', minutes: '', audience: '', prerequisite: '', outcome: '' };
export default function PublicationComposer({
  surface = 'lab',
  fetcher = fetch,
  draft,
  csrfToken,
  dirty,
  parentBusy,
  canStart,
  onPending,
  onUnsavedPreparation,
  suggested = null,
  onSuggestionUsed,
  suggestionVolatile = false,
  openRequest = 0,
  onClosed,
  projectNotice = null,
  aiAsk,
  onAiTitle,
  disclosureRevision = 0,
  presetTags,
}: Props) {
  const panel = useRef<HTMLDetailsElement>(null);
  // The ordinary writing screen has one entry to publishing: 「公開する」 at the top right. The
  // panel stays out of the page until that is pressed and leaves again when closed (#267).
  const [panelOpen, setPanelOpen] = useState(false);
  useEffect(() => {
    const details = panel.current;
    if (!openRequest || !details) return;
    // Unhide synchronously so the scroll and focus below land on a rendered element.
    details.hidden = false;
    details.open = true;
    setPanelOpen(true);
    details.scrollIntoView({ block: 'start' });
    // Focus the heading the reader landed on, so keyboard and screen-reader users arrive too.
    details.querySelector('summary')?.focus({ preventScroll: true });
    if (presetTags?.length)
      setFields((f) => (f.tags.trim() ? f : { ...f, tags: presetTags.join(', ') }));
    // Only a new press of 「公開する」 reads the tags again.
  }, [openRequest]);
  const ordinary = surface === 'ordinary';
  const [optionalOpen, setOptionalOpen] = useState(false);
  const client = useMemo(() => createPublicationClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const profiles = useMemo(() => createProfileClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const [fields, setFields] = useState(empty);
  const [tagCandidates, setTagCandidates] = useState<string[]>([]);
  // Offer tags other students already use (public articles only); a failed read just offers none.
  useEffect(() => {
    if (!ordinary) return;
    const controller = new AbortController();
    createPublicDiscoveryClient(fetcher, 'ordinary')
      .read(controller.signal)
      .then(({ cards }) => {
        const counts = new Map<string, number>();
        for (const { entry } of cards)
          for (const tag of new Set(entry.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
        setTagCandidates(
          [...counts]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'))
            .map(([tag]) => tag)
            .slice(0, 30),
        );
      })
      .catch(() => {});
    return () => controller.abort();
  }, [fetcher, ordinary]);
  // Keep the optional reader notes open whenever one of them already has text.
  const optionalFilled = Boolean(fields.audience || fields.prerequisite || fields.outcome);
  useEffect(() => {
    if (optionalFilled) setOptionalOpen(true);
  }, [optionalFilled]);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mutationPending, setMutationPending] = useState(false);
  const [known, setKnown] = useState(false);
  const [readError, setReadError] = useState(false);
  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [receipt, setReceipt] = useState<PublicationReceipt | null>(null);
  /** Bumped on each confirmed publication; remounts the burst. */
  const [celebration, setCelebration] = useState(0);
  /** The card after a confirmed publication: whether it was the first one for this draft. */
  const [cheer, setCheer] = useState<{ first: boolean } | null>(null);
  const [attempt, setAttempt] = useState<PublicationAttempt | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const confirmedFor = useRef<{
    draft: EditorDraft;
    profile: PublicProfile | null;
    fields: typeof empty;
  } | null>(null);
  const confirmationCurrent =
    confirmed &&
    !dirty &&
    confirmedFor.current?.draft.id === draft.id &&
    confirmedFor.current.draft.version === draft.version &&
    confirmedFor.current.draft.title === draft.title &&
    confirmedFor.current.draft.body === draft.body &&
    confirmedFor.current.profile === profile &&
    confirmedFor.current.fields === fields;
  const [message, setMessage] = useState('公開準備の状態を確認しています…');
  const lock = useRef(false);
  const mounted = useRef(true);
  const started = useRef(false);
  const tags = canonicalTags(fields.tags.trim() ? fields.tags.split(',') : []);
  const metadata = checkedMetadata({
    summary: fields.summary,
    tags: tags ?? [null],
    // #307: no reading-time input. Left out, the server derives it from the published body; only an
    // agent's suggestion (applySuggestion) still sends a number.
    minutes: /^\d{1,3}$/.test(fields.minutes)
      ? Number(fields.minutes)
      : fields.minutes
        ? NaN
        : undefined,
    audience: fields.audience,
    prerequisite: fields.prerequisite,
    outcome: fields.outcome,
  });
  const sourceValid = Boolean(
    referencedMediaIds(draft.body).length <= MEDIA_PER_DRAFT &&
    hasVisibleCharacter(draft.title) &&
    draft.body.trim() &&
    [draft.title, draft.body].every(
      (value) =>
        !value.includes('\0') &&
        new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(value)) === value,
    ),
  );
  async function run(action: () => Promise<void>, mutating = false) {
    if (lock.current || !canStart()) return;
    lock.current = true;
    setBusy(true);
    setMutationPending(mutating);
    onPending(true, mutating);
    try {
      await action();
    } finally {
      lock.current = false;
      onPending(false);
      if (mounted.current) {
        setBusy(false);
        setMutationPending(false);
      }
    }
  }
  async function refresh() {
    await run(async () => {
      setCheer(null);
      setConfirmed(false);
      setMessage('保存済みの公開記録とプロフィールを確認しています…');
      try {
        const [existing, author] = await Promise.all([client.read(draft.id), profiles.read()]);
        if (!mounted.current) return;
        setReceipt(existing);
        if (existing && (!known || (attempt && matchesPublication(existing, attempt)))) {
          const e = existing.entry;
          setFields((current) =>
            Object.values(current).some(Boolean)
              ? current
              : {
                  summary: e.summary,
                  tags: e.tags.join(', '),
                  minutes: '',
                  audience: e.audience,
                  prerequisite: e.prerequisite,
                  outcome: e.outcome,
                },
          );
        }
        // A draft started from this week's topic offers the topic's tag (DECISIONS 2026-12-01).
        const topicTag = !existing && ordinary ? rememberedTopic(draft.id) : null;
        if (topicTag)
          setFields((current) =>
            Object.values(current).some(Boolean) ? current : { ...current, tags: topicTag },
          );
        setProfile(author);
        setKnown(true);
        setReadError(false);
        setUncertain(false);
        if (existing)
          setMessage(
            attempt
              ? matchesPublication(existing, attempt)
                ? `確認した保存済みの版 ${existing.sourceVersion} の公開を確認しました。手元の追加編集は公開していません。`
                : '異なる内容の公開記録が見つかりました。上書きや再公開は行いません。手元の編集は残しています。'
              : `保存済みの版 ${existing.sourceVersion} は、すでに${ordinary ? '' : 'ローカルで'}公開されています。${ordinary ? '下書きを保存してから、同じURLの記事を更新できます。' : '下書きの更新は公開記事に反映しません。'}`,
          );
        else {
          setAttempt(null);
          setMessage(
            attempt
              ? '公開をまだ確認できませんでした。保存版・公開情報を確認し直してから、必要なら改めて操作してください。自動では再送しません。'
              : '公開する保存済みの版と、読者に表示される情報を確認してください。',
          );
        }
      } catch {
        if (mounted.current) {
          setKnown(false);
          setReadError(true);
          setReceipt(null);
          setConfirmed(false);
          setMessage(
            '公開記録を確認できませんでした。未公開とは判断せず、再送もしません。手元の文章と入力は残しています。',
          );
        }
      }
    });
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onPending(false);
      onUnsavedPreparation(false);
    };
  }, [onPending, onUnsavedPreparation]);
  useEffect(() => {
    if (!parentBusy && !started.current && canStart()) {
      started.current = true;
      void refresh();
    }
  }, [parentBusy, client]);
  useEffect(
    () => setConfirmed(false),
    [dirty, draft.id, draft.version, draft.title, draft.body, profile, fields],
  );
  const hasPreparation =
    uncertain ||
    Boolean(
      ordinary &&
      receipt &&
      (!metadata ||
        metadata.summary !== receipt.entry.summary ||
        JSON.stringify(metadata.tags) !== JSON.stringify(receipt.entry.tags) ||
        (metadata.minutes !== undefined && metadata.minutes !== receipt.entry.minutes) ||
        metadata.audience !== receipt.entry.audience ||
        metadata.prerequisite !== receipt.entry.prerequisite ||
        metadata.outcome !== receipt.entry.outcome),
    ) ||
    (Object.values(fields).some(Boolean) &&
      (!receipt || Boolean(attempt && !matchesPublication(receipt, attempt))));
  useEffect(
    () => onUnsavedPreparation(hasPreparation, uncertain),
    [hasPreparation, uncertain, onUnsavedPreparation],
  );
  useEffect(() => {
    if (!mutationPending && !uncertain && !hasPreparation) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [mutationPending, uncertain, hasPreparation]);
  async function publish() {
    if (
      !known ||
      readError ||
      (receipt && (!ordinary || draft.version <= receipt.sourceVersion)) ||
      uncertain ||
      dirty ||
      parentBusy ||
      !sourceValid ||
      !profile ||
      !metadata ||
      !confirmationCurrent
    )
      return;
    const snapshot: PublicationAttempt = {
      draft: { ...draft },
      metadata: { ...metadata, tags: [...metadata.tags] },
      author: { ...profile },
    };
    const firstTime = !receipt;
    await run(async () => {
      setCheer(null);
      setAttempt(snapshot);
      setConfirmed(false);
      setMessage(
        `保存済みの版 ${snapshot.draft.version} を${ordinary ? '' : 'ローカルで'}公開しています…`,
      );
      try {
        const id = await client.publish(
          snapshot.draft.id,
          snapshot.draft.version,
          snapshot.metadata,
          true,
          referencedMediaIds(snapshot.draft.body),
          receipt?.sourceVersion,
        );
        const existing = await client.read(snapshot.draft.id);
        if (!mounted.current) return;
        if (!existing || existing.contentId !== id) throw new Error();
        setReceipt(existing);
        setKnown(true);
        setReadError(false);
        setUncertain(false);
        if (matchesPublication(existing, snapshot)) {
          setCelebration((n) => n + 1);
          setCheer({ first: firstTime });
        }
        setMessage(
          matchesPublication(existing, snapshot)
            ? `確認した保存済みの版 ${existing.sourceVersion} を${ordinary ? '' : 'ローカルで'}公開しました。手元の追加編集は公開していません。`
            : '異なる内容の公開記録が見つかりました。上書きや再公開は行いません。手元の編集は残しています。',
        );
      } catch {
        if (mounted.current) {
          setUncertain(true);
          setMessage(
            '公開結果を確認できませんでした。自動で再送せず、公開記録を確認してください。手元の文章と入力は残しています。',
          );
        }
      }
    }, true);
  }
  function change(key: keyof typeof fields, value: string) {
    onUnsavedPreparation(true);
    setFields((f) => ({ ...f, [key]: value }));
    setConfirmed(false);
  }
  function applySuggestion() {
    if (!suggested) return;
    onUnsavedPreparation(true);
    setFields((f) => ({
      summary: suggested.summary || f.summary,
      tags: suggested.tags.length ? suggested.tags.join(', ') : f.tags,
      minutes: suggested.minutes ? String(suggested.minutes) : f.minutes,
      audience: suggested.audience || f.audience,
      prerequisite: suggested.prerequisite || f.prerequisite,
      outcome: suggested.outcome || f.outcome,
    }));
    setSuggestionUsed(suggested);
    onSuggestionUsed?.();
    setConfirmed(false);
  }
  // Best-effort notice only (owner decision 2026-11-22): it never blocks publishing.
  const secretFindings = useMemo(
    () => scanDraft(draft.title, draft.body),
    [draft.title, draft.body],
  );
  // #302: like the secret notice, a reminder that never blocks publishing.
  const savedAiMemos = useMemo(() => findAiMemos(draft.body).length, [draft.body]);
  // #303: the same reminder for 「（写真：…）」 markers the agent left for images.
  const savedPhotoMarkers = useMemo(() => findPhotoMarkers(draft.body).length, [draft.body]);
  const [suggestionUsed, setSuggestionUsed] = useState<AgentArticleMetadata | null>(null);
  const suggestionOffered = Boolean(
    suggested &&
    suggestionUsed !== suggested &&
    (suggested.summary ||
      suggested.tags.length ||
      suggested.audience ||
      suggested.prerequisite ||
      suggested.outcome),
  );
  const showForm =
    ordinary || !receipt || Boolean(attempt && !matchesPublication(receipt, attempt));
  const readOnly =
    Boolean(receipt && (!ordinary || draft.version <= receipt.sourceVersion)) || uncertain;
  return (
    <section
      className="publication-composer"
      aria-label={ordinary ? '保存済み版の公開' : '保存済み版のローカル公開'}
    >
      {suggestionOffered && suggestionVolatile && !readOnly && (
        <p className="publication-suggestion-note">
          AIの概要・タグの候補あり・この画面を離れると消えます
        </p>
      )}
      <details
        ref={panel}
        hidden={ordinary && !panelOpen}
        onToggle={(event) => {
          if (!ordinary) return;
          const open = event.currentTarget.open;
          setPanelOpen(open);
          if (!open) onClosed?.();
        }}
      >
        <summary>
          {ordinary
            ? receipt
              ? '記事を公開・更新する'
              : '記事を公開する'
            : '公開前の確認（ローカル専用）'}
        </summary>
        <div className="publication-content">
          {!ordinary && <h3>保存した版を確認して、ローカルで公開</h3>}
          {!ordinary && (
            <p className="publication-local-notice">
              架空のデータを使うローカル検証です。実際の学校サービスや本番への公開ではありません。
            </p>
          )}
          {/* After a confirmed publication the card below says it in plain words; the exact
              record stays for screen readers. */}
          <p
            className={'publication-message' + (ordinary && cheer && receipt ? ' sr-only' : '')}
            aria-live="polite"
            aria-atomic="true"
          >
            {message}
          </p>
          {ordinary && celebration > 0 && <Celebration key={celebration} />}
          {ordinary && cheer && receipt && (
            <PublishCheer
              key={'cheer-' + celebration}
              kind="articles"
              id={receipt.contentId}
              title={receipt.entry.title}
              profileId={profile?.id ?? null}
              first={cheer.first}
            />
          )}
          <Button
            className={ordinary ? 'publication-recheck' : undefined}
            disabled={busy || parentBusy}
            onClick={() => void refresh()}
          >
            公開準備・記録を確認
          </Button>
          {dirty && (
            <p className="publication-warning">
              手元に未保存の変更があります。先に下書きを保存してください。公開の確認は解除されています。
            </p>
          )}
          {!sourceValid && (
            <p className="publication-warning">
              見える文字を1つ以上含むタイトルと、空白だけではない本文を保存してください。使用できない文字がないことも確認してください。
            </p>
          )}
          {known && !profile && (
            <p className="publication-warning">
              公開プロフィールがまだありません。
              {ordinary ? (
                <a href="/account#profile">アカウントでプロフィールを作成</a>
              ) : (
                '画面下の「公開プロフィールを準備する」で作成'
              )}
              し、そのあと公開準備を確認してください。
            </p>
          )}
          {readError && (
            <p className="publication-warning">
              記録が取得できない場合は、未公開として扱いません。
            </p>
          )}
          {profile && ordinary && (
            <p className="publication-byline">
              <span aria-hidden="true">{profile.initials}</span>
              投稿者：<strong>{profile.displayName}</strong>
              {[profile.department, profile.yearLabel].filter(Boolean).join(' / ') && (
                <> · {[profile.department, profile.yearLabel].filter(Boolean).join(' / ')}</>
              )}
            </p>
          )}
          {profile && !ordinary && (
            <div className="publication-author">
              <span aria-hidden="true">{profile.initials}</span>
              <div>
                <strong>投稿者として表示するプロフィール</strong>
                <p>
                  {profile.displayName} ·{' '}
                  {[profile.department, profile.yearLabel].filter(Boolean).join(' / ')}
                </p>
                <p>{profile.bio}</p>
              </div>
            </div>
          )}
          {receipt && ordinary && (
            <section className="publication-receipt is-compact" aria-label="公開済みの記録">
              <p>
                <span className="publication-live">公開中</span>版 {receipt.sourceVersion}「
                {receipt.entry.title}」
              </p>
              <p className="publication-receipt-links">
                <a
                  href={publicPaths(surface).article(receipt.contentId)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  ログインなしの読者画面を開く ↗
                </a>
                <a href="/account#publications">公開の停止はマイページから</a>
              </p>
              <p className="publication-receipt-hint">
                下書きを直して保存すると、同じURLのまま更新できます。
              </p>
            </section>
          )}
          {receipt && !ordinary && (
            <section className="publication-receipt" aria-label="公開済みの記録">
              <h4>公開した保存済みの版 {receipt.sourceVersion}</h4>
              <p>{receipt.entry.title}</p>
              <p>{receipt.entry.summary}</p>
              <p>
                {ordinary ? (
                  <>
                    <a href="/account#publications">自分の公開記録・公開停止を確認</a>
                    <span>
                      {' '}
                      同じURLで更新するには、下書きを編集・保存してから、下の公開情報を確認してください。通報への対応中・公開停止中の記事は更新できません。
                    </span>
                  </>
                ) : (
                  '初回公開のみの検証です。この記事の編集・公開取消・再公開は、この画面では行えません。'
                )}
              </p>
              <a
                href={publicPaths(surface).article(receipt.contentId)}
                target="_blank"
                rel="noopener noreferrer"
              >
                ログインなしの読者画面を開く ↗
              </a>
              <a href={publicPaths(surface).feed} target="_blank" rel="noopener noreferrer">
                新しい公開記事の一覧を開く ↗
              </a>
            </section>
          )}
          {showForm && (
            <>
              <details className="publication-snapshot">
                <summary>保存済みの版 {draft.version} の本文を確認</summary>
                <h4>{draft.title || '無題の下書き'}</h4>
                <SavedPreviewBoundary key={draft.version}>
                  <MarkdownRenderer
                    body={draft.body}
                    privateMedia={{ fetcher, scopeKey: csrfToken }}
                  />
                </SavedPreviewBoundary>
              </details>
              <MediaPublicationPreview body={draft.body} fetcher={fetcher} scopeKey={csrfToken} />
              {ordinary && (
                <CardImageChooser
                  kind="articles"
                  draftId={draft.id}
                  body={draft.body}
                  csrfToken={csrfToken}
                  fetcher={fetcher}
                />
              )}
              {secretFindings.length > 0 && (
                <div className="publication-secret-notice" role="note">
                  <p>
                    公開前に確かめてください。決まった形の検査で、秘密や個人情報に見える箇所がありました（検査は完全ではありません。全文を読んで決めてください）。
                  </p>
                  <ul>
                    {describeFindings(secretFindings)
                      .split('\n')
                      .map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                  </ul>
                </div>
              )}
              {savedAiMemos > 0 && (
                <div className="publication-secret-notice publication-ai-memo-notice" role="note">
                  <p>
                    保存済みの版に AI のメモ「（AIメモ：…）」が{savedAiMemos}
                    件残っています。このまま公開すると読者に見えます。書く画面の「AIメモを消す」で消せます。
                  </p>
                </div>
              )}
              {savedPhotoMarkers > 0 && (
                <div
                  className="publication-secret-notice publication-photo-marker-notice"
                  role="note"
                >
                  <p>
                    保存済みの版に写真・図の印「（写真：…）」が{savedPhotoMarkers}
                    か所残っています。このまま公開すると読者に見えます。書く画面の「画像」で印の位置に画像を入れるか、印を消してください。
                  </p>
                </div>
              )}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void publish();
                }}
              >
                <fieldset disabled={busy}>
                  <legend>
                    {receipt && ordinary
                      ? '更新後に読者へ表示する情報'
                      : receipt
                        ? '手元に保持している公開情報（未反映）'
                        : '読者に表示する情報'}
                  </legend>
                  {suggestionOffered && !readOnly && (
                    <div className="agent-suggestion" role="note">
                      <p>
                        AIの出力に、概要・タグ・想定読者などが入っていました。入れてから、自分で読んで直してください。
                      </p>
                      <Button className="agent-button" onClick={applySuggestion}>
                        AIの出力から入れる
                      </Button>
                    </div>
                  )}
                  {aiAsk && !readOnly && (
                    <AiSuggestPanel
                      ask={aiAsk}
                      title={draft.title}
                      body={draft.body}
                      disabled={busy}
                      onTitle={onAiTitle}
                      onSummary={(summary) => change('summary', summary)}
                      onTags={(suggested) => {
                        const now = fields.tags
                          .split(',')
                          .map((t) => t.trim())
                          .filter(Boolean);
                        change('tags', [...new Set([...now, ...suggested])].slice(0, 5).join(', '));
                      }}
                    />
                  )}
                  <label htmlFor="publication-summary">記事の概要（300文字以内）</label>
                  <textarea
                    id="publication-summary"
                    maxLength={600}
                    readOnly={readOnly}
                    value={fields.summary}
                    onChange={(event) => change('summary', event.target.value)}
                  />
                  <small>{Array.from(fields.summary).length}/300文字</small>
                  <label htmlFor="publication-tags">タグ（5件まで）</label>
                  <TagInput
                    id="publication-tags"
                    value={fields.tags}
                    readOnly={readOnly}
                    candidates={tagCandidates}
                    onChange={(value) => change('tags', value)}
                  />
                  {!tags && (
                    <p className="publication-warning">
                      タグの文字数・件数・重複を確認してください。
                    </p>
                  )}
                  {ordinary && (
                    <AiDisclosureChooser
                      key={'ai-disclosure-' + disclosureRevision}
                      kind="articles"
                      draftId={draft.id}
                      csrfToken={csrfToken}
                      fetcher={fetcher}
                    />
                  )}
                  {ordinary ? (
                    <details
                      className="publication-optional"
                      open={optionalOpen}
                      onToggle={(event) => setOptionalOpen(event.currentTarget.open)}
                    >
                      <summary>読者向けの補足（任意）</summary>
                      {(['audience', 'prerequisite', 'outcome'] as const).map((key) => (
                        <div key={key}>
                          <label htmlFor={'publication-' + key}>
                            {key === 'audience'
                              ? '想定読者（任意）'
                              : key === 'prerequisite'
                                ? '前提知識（任意）'
                                : '読んだあとにできること（任意）'}
                          </label>
                          <textarea
                            id={'publication-' + key}
                            maxLength={400}
                            readOnly={readOnly}
                            value={fields[key]}
                            onChange={(event) => change(key, event.target.value)}
                          />
                          <small>{Array.from(fields[key]).length}/200文字</small>
                        </div>
                      ))}
                    </details>
                  ) : (
                    <>
                      {(['audience', 'prerequisite', 'outcome'] as const).map((key) => (
                        <div key={key}>
                          <label htmlFor={'publication-' + key}>
                            {key === 'audience'
                              ? '想定読者（任意）'
                              : key === 'prerequisite'
                                ? '前提知識（任意）'
                                : '読んだあとにできること（任意）'}
                          </label>
                          <textarea
                            id={'publication-' + key}
                            maxLength={400}
                            readOnly={readOnly}
                            value={fields[key]}
                            onChange={(event) => change(key, event.target.value)}
                          />
                          <small>{Array.from(fields[key]).length}/200文字</small>
                        </div>
                      ))}
                    </>
                  )}
                </fieldset>
                {!receipt && projectNotice}
                <p className="publication-payload-note">
                  公開するのは保存済みの版 {draft.version}{' '}
                  のタイトルと本文、および上の情報とプロフィールです。手元の未保存の追記は含みません。
                </p>
                <label className="publication-confirm">
                  <input
                    type="checkbox"
                    checked={confirmationCurrent}
                    disabled={
                      busy ||
                      parentBusy ||
                      dirty ||
                      !known ||
                      readError ||
                      !profile ||
                      !metadata ||
                      !sourceValid ||
                      readOnly
                    }
                    onChange={(event) => {
                      confirmedFor.current = event.target.checked
                        ? { draft, profile, fields }
                        : null;
                      setConfirmed(event.target.checked);
                    }}
                  />
                  <span>
                    保存済みの版と公開情報を確認し、ログインしていない読者にも見える記事として
                    {ordinary ? '' : 'ローカルで'}
                    {receipt && ordinary ? '更新します（URLは変わりません）' : '公開します'}
                  </span>
                </label>
                <Button
                  className="publication-submit"
                  type="submit"
                  disabled={
                    busy ||
                    parentBusy ||
                    dirty ||
                    !known ||
                    readError ||
                    !profile ||
                    !metadata ||
                    !sourceValid ||
                    !confirmationCurrent ||
                    readOnly
                  }
                >
                  {receipt && ordinary
                    ? '確認した保存済み版で公開記事を更新'
                    : `確認した保存済み版を${ordinary ? '' : 'ローカルで'}公開`}
                </Button>
              </form>
            </>
          )}
          <p className="publication-scope-note">
            {ordinary
              ? '公開するのは確認した保存版だけです。下書きの続きは、公開後も本人だけが読めます。'
              : '在籍確認・通報通知・運営対応などの実サービスの条件は未完了です。この操作は本番の投稿利用を許可するものではありません。'}
          </p>
        </div>
      </details>
    </section>
  );
}
