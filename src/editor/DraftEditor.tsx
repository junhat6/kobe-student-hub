import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '@base-ui/react/button';
import { Link, useSearchParams } from 'react-router-dom';
import Breadcrumbs, { MY_PAGE_TRAIL } from '../shell/Breadcrumbs';
import MarkdownRenderer from '../MarkdownRenderer';
import { createDraftClient, type EditorDraft, type DraftSummary } from './draft-client';
import type { RescueChannel } from '../account/AccountSessionBoundary';
import './editor.css';
import PublicationComposer from './PublicationComposer';
import MediaAttachments, { type MediaAttachmentsHandle } from './MediaAttachments';
import ShopReviewGuide, { withShopReviewTemplate } from './ShopReviewGuide';
import AgentWritingPanel from '../agent/AgentWritingPanel';
import EditorialReview from '../community/EditorialReview';
import EditorialMarks from '../community/EditorialMarks';
import { useAgentDrafts } from '../agent/connections-client';
import { AgentProjectNotice, JournalIcon, projectName } from './AgentDraftProject';
import { AGENT_MCP_RELEASE_ENABLED } from '../shared/agent-release';
import { hasMetadata, type AgentArticle, type AgentArticleMetadata } from '../agent/article-format';
import { embedLineFromPaste } from '../shared/embed';
import { findAiMemos, removeAiMemos } from './ai-memo';
import { findPhotoMarkers, placeAtMarker } from './photo-marker';
import LoadingSkeleton from '../shared/LoadingSkeleton';
import { hasVisibleCharacter } from '../project-input';
import {
  formatMarkdown,
  insertOwnLine,
  textareaText,
  type MarkdownFormat,
  type MarkdownTool,
} from './markdown-format';
import type { AskAi, BodyEditorHandle } from './BodyEditor';
import { FORMAT_TOOLS, INSERT_ICON, MARKDOWN_ICON } from './format-tools';
import { SVG_FIGURE_MAX_BYTES } from '../shared/svg-figure';
import { askPrompt } from './chat/ask-prompt';
import TemplatePicker, { TopicStarter } from './TemplatePicker';
import { rememberTopic, type WritingTemplate } from '../shared/writing-prompts';
import { AiDraftStarter } from './AiWriting';
import { createAiAssistClient } from './ai-assist-client';
import { createAiDisclosureClient } from './ai-disclosure-client';
import ChatPane, { type Mode as ChatMode } from './chat/ChatPane';
import { ownAiBranchPrompt } from './chat/own-ai-tools';
import TitleIdeas from './chat/TitleIdeas';
import AiChangeReview from './chat/AiChangeReview';
import { createChatClient } from './chat/chat-client';
import { aiShare } from './chat/line-diff';
import Icon from '../shared/Icon';
import { applyEdits, isChatId, type ChatTurn } from '../shared/writing-chat';
/**
 * CodeMirror (#306) is its own chunk: fetched when the writing screen mounts, never part of the
 * top or article pages' initial JS. Only code is fetched; nothing private is requested.
 */
const loadBodyEditor = () => import('./BodyEditor');
// キャンバス（DECISIONS 2026-12-10）は開いたときだけ読み込む（React Flow を書く画面の chunk に入れない）。
const ChatCanvas = lazy(() => import('./chat/ChatCanvas'));
/** キャンバスを出せる幅（PC）。スマホは会話と記事の 2 枚の切り替えのまま。 */
const WIDE_QUERY = '(min-width: 900px)';
function useWide() {
  const [wide, setWide] = useState(() =>
    typeof window === 'undefined' || !window.matchMedia
      ? true
      : window.matchMedia(WIDE_QUERY).matches,
  );
  useEffect(() => {
    if (!window.matchMedia) return;
    const query = window.matchMedia(WIDE_QUERY);
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return wide;
}
const BodyEditor = React.lazy(loadBodyEditor);
class PreviewBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p role="alert">
        プレビューを表示できませんでした。編集に戻っても、手元の文章は残っています。
      </p>
    ) : (
      this.props.children
    );
  }
}
const same = (a: { title: string; body: string }, b: { title: string; body: string }) =>
  a.title === b.title && a.body === b.body;
const stamp = (n: number) =>
  new Intl.DateTimeFormat('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(n);
/** The ordinary writing screen shows the title count only from here up to the 200 limit (#279). */
const TITLE_COUNT_SHOWN_FROM = 180;
/** Routine progress and success are announced only; failures and warnings stay visible (原則6). */
const LIST_READY = '左の一覧から下書きを開くか、新しく作成できます。',
  LIST_EMPTY = '新しい下書きを作成して、書き始めましょう。',
  LIST_LOADING = '下書きを読み込んでいます…';
const QUIET_STATUS = new Set([
  LIST_LOADING,
  '新しい下書きを作成しています…',
  '送信した内容を保存しています…',
  '下書きを保存しました。',
  '保存済みの下書きを開きました。',
  '下書きを作成しました。タイトルや本文を書いてみましょう。',
]);
/** 本人が打ち終えてから、自分の AI の提案を記事に出すまでの間。 */
const OWN_PROPOSAL_TYPING_HOLD_MS = 4000;

export default function DraftEditor({
  csrfToken,
  fetcher = fetch,
  variant = 'lab',
  onNavigationRiskChange,
  rescue,
  writable = true,
  manageTab = 'drafts',
  publishedPanel,
}: {
  csrfToken: string;
  fetcher?: typeof fetch;
  variant?: 'lab' | 'ordinary';
  onNavigationRiskChange?: (value: boolean) => void;
  rescue?: RescueChannel;
  /** False only for a server-confirmed period outside participation: read and delete remain. */
  writable?: boolean;
  /** 記事の管理's tab (#270): 公開中 swaps the draft list for the publications in place. */
  manageTab?: 'drafts' | 'published';
  publishedPanel?: React.ReactNode;
}) {
  const ordinary = variant === 'ordinary';
  const showPublished = ordinary && manageTab === 'published' && Boolean(publishedPanel);
  const EditorRegion = ordinary ? 'section' : 'main';
  const client = useMemo(() => createDraftClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const aiAsk = useMemo(() => createAiAssistClient(csrfToken, fetcher), [csrfToken, fetcher]);
  // AI と話して書く (DECISIONS 2026-12-09): the conversation on the left, this editor on the right.
  const chatClient = useMemo(() => createChatClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const [chatOpen, setChatOpen] = useState(false);
  /** 書くセッション（DECISIONS 2026-12-17）を切り替えたら増やし、会話の欄をまっさらに作り直す。 */
  const [chatKey, setChatKey] = useState(0);
  const chatOpenRef = useRef(false);
  chatOpenRef.current = chatOpen;
  /**
   * both = side by side (on phones: the conversation); chat / article = that pane full screen;
   * canvas = the conversation tree and the article on one canvas (PC only, DECISIONS 2026-12-10).
   */
  const [chatView, setChatView] = useState<'both' | 'chat' | 'article' | 'canvas'>('both');
  /** The article was opened full screen from the canvas: Esc and 「戻す」 go back to the canvas. */
  const [fromCanvas, setFromCanvas] = useState(false);
  const wide = useWide();
  const view = !wide && chatView === 'canvas' ? 'both' : chatView;
  const [chatTurns, setChatTurns] = useState<ChatTurn[]>([]);
  const [chatState, setChatState] = useState<{
    mode: ChatMode;
    sending: string | null;
    limited: boolean;
  }>({ mode: 'hub', sending: null, limited: false });
  const backToCanvas = useCallback(() => {
    setFromCanvas(false);
    setChatView('canvas');
  }, []);
  useEffect(() => {
    if (!(fromCanvas && chatView === 'article')) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      backToCanvas();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fromCanvas, chatView, backToCanvas]);
  const [chatTags, setChatTags] = useState<string[]>([]);
  const [articleFresh, setArticleFresh] = useState(false);
  /** The AI's last change, already in the editor: kept by writing on or 受け入れる, undone by 戻す. */
  const [aiReview, setAiReview] = useState<{
    before: { title: string; body: string };
    after: { title: string; body: string };
    /** 誰の AI の変更か。own は自分の AI（by はその名前）、hub は Hub の AI。名前ではなく speaker で見分ける。 */
    speaker: ChatTurn['speaker'];
    by: string;
  } | null>(null);
  /** Lines the AI wrote in this draft's conversation, for the 「AI による生成」 level (G17). */
  const aiLines = useRef(new Set<string>());
  const aiLevel = useRef<'assisted' | 'generated' | null>(null);
  // Bumped after an AI draft set the 「AI が生成」 mark, so the publish panel reads it again.
  const [disclosureRevision, setDisclosureRevision] = useState(0);
  const [list, setList] = useState<DraftSummary[]>([]);
  const [listError, setListError] = useState(false);
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [text, setText] = useState({ title: '', body: '' });
  const [publishRequest, setPublishRequest] = useState(0);
  const publishOpener = useRef<HTMLButtonElement>(null);
  const [mutationPending, setMutationPending] = useState(false);
  const [preparationDirty, setPreparationDirty] = useState(false);
  const [publicationUncertain, setPublicationUncertain] = useState(false);
  const [publicationBusy, setPublicationBusy] = useState(false);
  const [publicationMutationPending, setPublicationMutationPending] = useState(false);
  const publicationLock = useRef(false);
  const preparationUnsaved = useRef(false);
  const [workBusy, setBusy] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaUncertain, setMediaUncertain] = useState(false);
  const busy = workBusy || mediaBusy;
  const [opening, setOpening] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  const [status, setStatus] = useState(LIST_LOADING);
  // The list may load before participation is known, so the closed wording is chosen at render.
  // The ordinary page shows the list as its own screen (#230 ①), so it is not 「左の」 there.
  const listWhere = ordinary ? '一覧から' : '左の一覧から';
  const shownStatus = writable
    ? status === LIST_READY
      ? listWhere + '下書きを開くか、新しく作成できます。'
      : status
    : status === LIST_READY
      ? listWhere + '下書きを開くと、読み返したり削除したりできます。'
      : status === LIST_EMPTY
        ? '保存した下書きはありません。'
        : status;
  const [problem, setProblem] = useState(false);
  const [autosavePaused, setAutosavePaused] = useState(false);
  const autosaveTimer = useRef<number | undefined>(undefined);
  /** 自動保存を待っている・送っている間（「保存中…」。保存できない状態のときだけ「未保存の変更あり」）。 */
  const [autosaveQueued, setAutosaveQueued] = useState(false);
  const [saving, setSaving] = useState(false);
  function cancelAutosave() {
    window.clearTimeout(autosaveTimer.current);
    autosaveTimer.current = undefined;
    setAutosaveQueued(false);
  }
  const onMediaBusy = useCallback((value: boolean) => {
    if (value) cancelAutosave();
    setMediaBusy(value);
  }, []);
  const onMediaUncertain = useCallback((value: boolean) => {
    if (value) cancelAutosave();
    setMediaUncertain(value);
  }, []);
  const [latest, setLatest] = useState<EditorDraft | null>(null);
  const [preview, setPreview] = useState(false);
  const previewBodyRef = useRef<HTMLDivElement>(null);
  const [deletion, setDeletion] = useState<'idle' | 'confirm' | 'pending' | 'unknown'>('idle');
  const deleteButton = useRef<HTMLButtonElement>(null),
    deleteCancel = useRef<HTMLButtonElement>(null);
  const newDraftButton = useRef<HTMLButtonElement>(null),
    focusAfterDelete = useRef(false),
    manageHeading = useRef<HTMLHeadingElement>(null),
    focusAfterLeave = useRef(false);
  const deletionOpen = ordinary && deletion !== 'idle',
    editingLocked =
      opening || !writable || (ordinary && (deletion === 'confirm' || deletion === 'pending'));
  // The body field's chunk starts loading with the writing screen, before a draft is opened.
  useEffect(() => {
    loadBodyEditor().catch(() => undefined);
  }, []);
  useEffect(() => {
    if (deletion === 'confirm') deleteCancel.current?.focus();
  }, [deletion]);
  useEffect(() => {
    if (ordinary && !busy && !draft && focusAfterDelete.current) {
      focusAfterDelete.current = false;
      // Without the create button (writes closed), focus stays in the editor area instead of body.
      (newDraftButton.current ?? document.getElementById('editor-main'))?.focus();
    }
  }, [ordinary, busy, draft]);
  useEffect(() => {
    if (ordinary && !draft && focusAfterLeave.current) {
      focusAfterLeave.current = false;
      manageHeading.current?.focus();
    }
  }, [ordinary, draft]);
  const [composing, setComposing] = useState(false);
  // Text before the last agent import and the publication fields the agent suggested. Both are
  // kept only in memory for the open draft; the ordinary save remains the only write.
  const [beforeAgent, setBeforeAgent] = useState<{
    draftId: string;
    title: string;
    body: string;
  } | null>(null);
  const [agentMetadata, setAgentMetadata] = useState<{
    draftId: string;
    metadata: AgentArticleMetadata;
    used: boolean;
  } | null>(null);
  // Suggestions live only in this page, so leaving before 「AIの出力から入れる」 loses them (#201).
  const agentSuggestionPending = Boolean(
    draft &&
    agentMetadata &&
    agentMetadata.draftId === draft.id &&
    !agentMetadata.used &&
    hasMetadata(agentMetadata.metadata),
  );
  const onSuggestionUsed = useCallback(
    () => setAgentMetadata((value) => value && { ...value, used: true }),
    [],
  );
  // Drafts an AI agent made through MCP, and its summary/tag suggestions (ordinary surface only).
  const [agentDrafts, dropDraftProject] = useAgentDrafts(
    ordinary && AGENT_MCP_RELEASE_ENABLED,
    fetcher,
    list,
  );
  /** #285: the owner's project an agent attached; only the owner's own private list carries it. */
  const projectOf = (id: string) => agentDrafts?.draftProjects.find((p) => p.draftId === id);
  const draftProject = draft ? projectOf(draft.id) : undefined;
  const compositionRef = useRef(false);
  /** 本人が最後に題か本文を打った時刻。自分の AI の提案は、打っている間は待たせる（打った節を上書きしない）。 */
  const typedAt = useRef(0);
  const pendingFormat = useRef<MarkdownFormat | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<BodyEditorHandle>(null);
  const mediaRef = useRef<MediaAttachmentsHandle>(null);
  const imagePicker = useRef<HTMLInputElement>(null);
  const svgPicker = useRef<HTMLInputElement>(null);
  const [pasteError, setPasteError] = useState('');
  // 「Markdown を見る」。この画面を開いている間だけ保つ（端末の保存領域には書かない。下書きの中身と同じく何も残さない）。
  const [rawMarkdown, setRawMarkdown] = useState(false);
  const toggleRaw = () => setRawMarkdown((now) => !now);
  // 「/AI に…」で左の会話へ送る頼み。id で同じ頼みを 2 回送らない。
  const [chatRequest, setChatRequest] = useState<{ id: number; prompt: string } | null>(null);
  useEffect(() => setPasteError(''), [draft?.id]);
  const currentText = useRef(text);
  currentText.current = text;
  const dirty = Boolean(draft && !same(text, draft));
  // Writing on after an AI change keeps it: the review bar leaves once the text is no longer the AI's.
  useEffect(() => {
    if (aiReview && !same(text, aiReview.after)) setAiReview(null);
  }, [text, aiReview]);
  const bytes = useMemo(() => new TextEncoder().encode(text.body).byteLength, [text.body]);
  const invalid =
    Array.from(text.title).length > 200
      ? 'タイトルは200文字以内にしてください。'
      : text.title !== '' && !hasVisibleCharacter(text.title)
        ? 'タイトルには見える文字を1つ以上入れてください。'
        : bytes > 262144
          ? '本文の容量が上限の256 KiBを超えています。'
          : '';
  const saveDisabled =
    busy ||
    publicationBusy ||
    deletionOpen ||
    !dirty ||
    !writable ||
    Boolean(invalid) ||
    (ordinary && (problem || composing));
  async function run(operation: () => Promise<void>, mutating = false) {
    if (lock.current || publicationLock.current) return;
    cancelAutosave();
    lock.current = true;
    setBusy(true);
    if (mutating) {
      setMutationPending(true);
      onNavigationRiskChange?.(true);
    }
    try {
      await operation();
    } finally {
      lock.current = false;
      if (mounted.current) {
        setBusy(false);
        if (mutating) setMutationPending(false);
      }
    }
  }
  const onPublicationPending = useCallback((value: boolean, mutating = false) => {
    if (value) cancelAutosave();
    publicationLock.current = value;
    setPublicationBusy(value);
    setPublicationMutationPending(value && mutating);
  }, []);
  const onUnsavedPreparation = useCallback((value: boolean, uncertain = false) => {
    if (uncertain) cancelAutosave();
    preparationUnsaved.current = value;
    setPreparationDirty(value);
    setPublicationUncertain(uncertain);
  }, []);
  const canPublishStart = useCallback(
    () => !lock.current && !publicationLock.current && (!ordinary || (!problem && !deletionOpen)),
    [ordinary, problem, deletionOpen],
  );
  function remember(value: EditorDraft) {
    setList((rows) =>
      [
        { id: value.id, title: value.title, version: value.version, updatedAt: value.updatedAt },
        ...rows.filter((r) => r.id !== value.id),
      ]
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, 20),
    );
  }
  async function refresh() {
    await run(async () => {
      try {
        const rows = await client.list();
        if (!mounted.current) return;
        setList(rows);
        setListError(false);
        if (!draft) setStatus(rows.length ? LIST_READY : LIST_EMPTY);
      } catch {
        if (mounted.current) {
          setListError(true);
          if (!draft) setStatus('一覧を読み込めませんでした。もう一度お試しください。');
        }
      }
    });
  }
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const provideRescue = rescue?.provide;
  // Lets the session boundary keep unsaved text in memory when the session expires.
  useLayoutEffect(() => {
    if (!provideRescue) return;
    provideRescue(() => {
      const current = draftRef.current,
        value = currentText.current;
      return current && !same(value, current)
        ? { kind: 'article' as const, draftId: current.id, title: value.title, body: value.body }
        : null;
    });
    return () => provideRescue(null);
  }, [provideRescue]);
  const pendingRescue = useRef(rescue?.pending ?? null);
  const rescueRestored = rescue?.restored;
  // The server decides whether the new session owns the draft; the text is only applied after it opens.
  async function restoreRescue() {
    const value = pendingRescue.current;
    pendingRescue.current = null;
    if (value?.kind !== 'article') return;
    await run(async () => {
      setOpening(true);
      setStatus('保存できなかった文章を下書きに戻しています…');
      try {
        const opened = await client.read(value.draftId);
        if (!mounted.current) return;
        if (opened.id !== value.draftId) throw Error('Unexpected draft');
        open(opened);
        setText({ title: value.title, body: value.body });
        setStatus(
          same(value, opened)
            ? '保存できなかった文章は、すでに保存済みの版と同じでした。'
            : 'ログインが切れる前の文章を下書きに戻しました。まだ保存されていません。',
        );
        rescueRestored?.();
      } catch {
        if (mounted.current)
          setStatus(
            '保存できなかった文章を、このアカウントの下書きとして開けませんでした。上に残した文章をコピーして使ってください。',
          );
      } finally {
        if (mounted.current) setOpening(false);
      }
    });
  }
  useEffect(() => {
    mounted.current = true;
    void refresh().then(() => {
      if (mounted.current) return restoreRescue();
    });
    return () => {
      mounted.current = false;
    };
  }, [client]);
  const navigationRisk =
    dirty ||
    agentSuggestionPending ||
    (ordinary &&
      (mutationPending ||
        publicationMutationPending ||
        preparationDirty ||
        deletionOpen ||
        mediaBusy ||
        mediaUncertain));
  useLayoutEffect(() => {
    onNavigationRiskChange?.(navigationRisk);
  }, [navigationRisk, onNavigationRiskChange]);
  useEffect(
    () => () => {
      onNavigationRiskChange?.(false);
    },
    [onNavigationRiskChange],
  );
  useEffect(() => {
    if (!navigationRisk) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [navigationRisk]);
  function maySwitch(leaving = false) {
    const away = leaving ? '記事の管理へ戻ると' : '別の下書きへ移ると';
    return (
      (!dirty && !preparationUnsaved.current && !agentSuggestionPending) ||
      window.confirm(
        !dirty && !preparationUnsaved.current
          ? `AIの出力の概要・タグなどをまだ入れていません。${away}、この候補は消えます。移動しますか？`
          : ordinary
            ? `未保存の編集があります。${away}、この画面の変更は失われます。移動しますか？`
            : `未保存の編集・公開情報があります。${away}、この画面の変更は失われます。移動しますか？`,
      )
    );
  }
  function applyAgentArticle(article: AgentArticle) {
    if (!draft || editingLocked || compositionRef.current) return;
    cancelAutosave();
    pendingFormat.current = null;
    setBeforeAgent({ draftId: draft.id, ...currentText.current });
    setAgentMetadata({ draftId: draft.id, metadata: article.metadata, used: false });
    setText((t) => ({ title: article.title || t.title, body: article.body || t.body }));
    setPreview(true);
    setStatus(
      hasMetadata(article.metadata)
        ? 'AIの出力を下書きに反映しました。概要・タグなどは、右上の「公開する」を押して「AIの出力から入れる」で入れてください。この画面を離れると消えます。'
        : 'AIの出力を下書きに反映しました。プレビューで読み、違うところを直してください。',
    );
  }
  function undoAgentArticle() {
    if (!draft || !beforeAgent || beforeAgent.draftId !== draft.id || editingLocked) return;
    cancelAutosave();
    pendingFormat.current = null;
    setText({ title: beforeAgent.title, body: beforeAgent.body });
    setBeforeAgent(null);
    // The undone output must not come back through 「AIの出力から入れる」 either.
    setAgentMetadata(null);
    setStatus('AIの出力を反映する前の文章に戻しました。');
  }
  /**
   * A draft the AI wrote from the author's memo or interview answers (DECISIONS 2026-12-07). It goes
   * through the usual edit → autosave path, and the 「AI が生成」 mark is set so publishing shows it;
   * the author can change the mark in the publish panel.
   */
  function applyAiDraft(value: { title: string; body: string }) {
    if (!draft || editingLocked || compositionRef.current) return;
    cancelAutosave();
    pendingFormat.current = null;
    setText((t) => ({ title: t.title.trim() ? t.title : value.title, body: value.body }));
    setPreview(false);
    setStatus(
      'AI の下書きを反映しました。「（AIメモ：…）」の部分を、自分の言葉で書き換えてください。',
    );
    createAiDisclosureClient(csrfToken, fetcher)
      .choose('articles', draft.id, 'generated')
      .then(() => {
        if (mounted.current) setDisclosureRevision((n) => n + 1);
      })
      .catch(() => {
        if (mounted.current)
          setStatus('AI の下書きを反映しました。公開の設定で「AI による生成」を選んでください。');
      });
  }
  function open(value: EditorDraft) {
    pendingFormat.current = null;
    setBeforeAgent(null);
    compositionRef.current = false;
    setComposing(false);
    setDraft(value);
    setText({ title: value.title, body: value.body });
    setLatest(null);
    setProblem(false);
    setAutosavePaused(false);
    setDeletion('idle');
    setPreview(false);
    setAiReview(null);
    setChatTags([]);
    tagsSeeded.current = false;
    aiLines.current = new Set();
    aiLevel.current = null;
    setStatus(
      value.title
        ? '保存済みの下書きを開きました。'
        : '下書きを作成しました。タイトルや本文を書いてみましょう。',
    );
    // While talking with the AI, the cursor stays in the conversation.
    if (!chatOpenRef.current) requestAnimationFrame(() => titleRef.current?.focus());
  }
  /** The draft a conversation writes into: created on the first message, not on opening the screen. */
  async function ensureChatDraft(): Promise<string | null> {
    if (draft) return draft.id;
    // The first message can come while the draft list is still loading: wait for it, briefly.
    for (let waited = 0; lock.current && waited < 10000; waited += 100)
      await new Promise((r) => setTimeout(r, 100));
    if (!writable || lock.current || publicationLock.current || !mounted.current) return null;
    let id: string | null = null;
    await run(async () => {
      setOpening(true);
      try {
        const value = await client.createEmpty();
        if (mounted.current) {
          remember(value);
          open(value);
          id = value.id;
        }
      } catch {
        if (mounted.current)
          setStatus('下書きを作成できませんでした。少し時間をおいてお試しください。');
      } finally {
        if (mounted.current) setOpening(false);
      }
    }, true);
    return id;
  }
  /**
   * An answer's changes go straight into the article (the author sees them grow), with a review bar
   * to keep or undo them. 別の答え replaces the change it answers again, if nothing was written since.
   */
  function applyChatTurn(turn: ChatTurn, again: boolean): boolean {
    if (!draft || editingLocked || compositionRef.current) return false;
    if (turn.speaker === 'own' && Date.now() - typedAt.current < OWN_PROPOSAL_TYPING_HOLD_MS)
      return false;
    const now = currentText.current;
    const base = again && aiReview && same(now, aiReview.after) ? aiReview.before : now;
    const next = applyEdits({ title: base.title, tags: chatTags, body: base.body }, turn.edits);
    for (const section of turn.edits.sections)
      for (const line of section.body.split('\n'))
        if (line.trim()) aiLines.current.add(line.trim());
    setChatTags(next.tags);
    if (next.title === base.title && next.body === base.body) {
      if (again && aiReview && same(now, aiReview.after)) {
        cancelAutosave();
        setText(base);
        setAiReview(null);
      }
      return true;
    }
    cancelAutosave();
    pendingFormat.current = null;
    const after = { title: next.title, body: next.body };
    const by = turn.speaker === 'own' ? (turn.agent ?? '自分の AI') : 'Hub の AI';
    // 自分の AI の提案が続けて届いたら、本人がまだ触っていない間は 1 つの差分にまとめる（戻すで全部戻る）。
    const before =
      turn.speaker === 'own' &&
      aiReview?.speaker === 'own' &&
      aiReview.by === by &&
      same(now, aiReview.after)
        ? aiReview.before
        : base;
    setText(after);
    setAiReview({ before, after, by, speaker: turn.speaker });
    if (chatView !== 'article') setArticleFresh(true);
    syncAiLevel(after.body);
    return true;
  }
  /** G17: mostly the AI's lines → 「AI が生成」, some → 「AI で手伝った」. The author can change it when publishing. */
  function syncAiLevel(body: string) {
    if (!draft) return;
    const share = aiShare(body, aiLines.current);
    const level = share >= 0.5 ? 'generated' : share > 0 ? 'assisted' : null;
    if (!level || level === aiLevel.current) return;
    aiLevel.current = level;
    createAiDisclosureClient(csrfToken, fetcher)
      .choose('articles', draft.id, level)
      .then(() => {
        if (mounted.current) setDisclosureRevision((n) => n + 1);
      })
      .catch(() => {
        aiLevel.current = null;
      });
  }
  /** 開いたセッションの会話が集めたタグ（画面だけが持つ）を、読み込んだ会話から 1 回だけ戻す。 */
  const tagsSeeded = useRef(false);
  const onChatTurns = useCallback((turns: ChatTurn[]) => {
    setChatTurns(turns);
    if (turns.length && !tagsSeeded.current) {
      tagsSeeded.current = true;
      setChatTags((now) =>
        turns.reduce(
          (tags, t) =>
            applyEdits(
              { title: '', tags, body: '' },
              { title: '', tags: t.edits.tags, sections: [] },
            ).tags,
          now,
        ),
      );
    }
    for (const turn of turns)
      for (const section of turn.edits.sections)
        for (const line of section.body.split('\n'))
          if (line.trim()) aiLines.current.add(line.trim());
  }, []);
  function undoAiChange() {
    if (!aiReview || editingLocked || compositionRef.current) return;
    cancelAutosave();
    pendingFormat.current = null;
    setText(aiReview.before);
    setAiReview(null);
    setStatus('AI が直す前の記事に戻しました。');
  }
  /** Back to 記事の管理 (#230 ①). Same guards as switching drafts; nothing is sent or deleted. */
  function leave() {
    if (!ordinary || !draft || lock.current || publicationLock.current || deletionOpen) return;
    if (!maySwitch(true)) return;
    closeDraft();
    setChatOpen(false);
    setChatView('both');
    focusAfterLeave.current = true;
    setStatus(list.length ? LIST_READY : LIST_EMPTY);
  }
  /** 開いている下書きを閉じる（記事の管理へ戻る・新しく書く）。送るもの・消すものはない。 */
  function closeDraft() {
    cancelAutosave();
    pendingFormat.current = null;
    compositionRef.current = false;
    setComposing(false);
    setBeforeAgent(null);
    setAgentMetadata(null);
    setFromCanvas(false);
    setChatTurns([]);
    setAiReview(null);
    setChatTags([]);
    setDraft(null);
    setText({ title: '', body: '' });
    setLatest(null);
    setProblem(false);
    setAutosavePaused(false);
    setPreview(false);
  }
  /** 会話の欄を作り直す（別のセッションを開いた・新しく書く）。前のセッションへの頼みは送らない。 */
  function freshChat() {
    setChatRequest(null);
    setChatKey((k) => k + 1);
  }
  /**
   * 新しく書く（DECISIONS 2026-12-17）：今の下書きを閉じ、空の会話を開く。下書きは最初の返事を送ったときに作る。
   * 開いている下書きは自動保存のとおり残り、「これまでの会話」から戻れる。
   */
  async function startNewSession() {
    if (draftRef.current && !(await readyToSwitch())) return;
    // Opened from the address while the draft list still loads: wait for it, briefly.
    for (let waited = 0; lock.current && waited < 10000; waited += 100)
      await new Promise((r) => setTimeout(r, 100));
    if (!mounted.current || lock.current || publicationLock.current || deletionOpen) return;
    if (draftRef.current) {
      closeDraft();
      setStatus(list.length ? LIST_READY : LIST_EMPTY);
    }
    freshChat();
    setChatOpen(true);
  }
  /**
   * セッションを切り替える前に、書きかけの本文を保存する（自動保存を待つ間に押しても確かめを出さない）。
   * 保存できなかった・公開の設定が残っているときだけ、今までどおり確かめる。
   */
  async function readyToSwitch() {
    const open = draftRef.current;
    if (!open) return true;
    let clean = same(currentText.current, open);
    if (!clean) {
      const saved = await save();
      clean = Boolean(saved && same(currentText.current, saved));
    }
    return (clean && !preparationUnsaved.current && !agentSuggestionPending) || maySwitch();
  }
  /** これまでの会話から 1 つ開く（URL の ?chat=<id> も同じ）。 */
  async function openSession(id: string) {
    if (draftRef.current?.id === id) {
      setChatOpen(true);
      return;
    }
    await openChatDraft(id);
  }
  /** 書く画面を開いたら直前のセッションに戻る：公開していない、いちばん最近触ったセッション。無ければ新しく書く。 */
  async function latestSession(): Promise<string | null> {
    try {
      const sessions = await chatClient.sessions();
      return sessions.find((s) => s.published === null)?.draftId ?? null;
    } catch {
      return null;
    }
  }
  /** /drafts?chat=<id>（自分の AI が案内する URL）：その下書きを開き、会話を横に出す。 */
  async function openChatDraft(id: string) {
    if (!(await readyToSwitch())) return;
    // The draft list may start loading meanwhile: wait for it, briefly, then open without a gap.
    for (let waited = 0; lock.current && waited < 10000; waited += 100)
      await new Promise((r) => setTimeout(r, 100));
    if (!mounted.current) return;
    setChatOpen(true);
    await choose(id, true);
  }
  async function choose(id: string, checked = false) {
    if (lock.current || publicationLock.current || deletionOpen || (!checked && !maySwitch()))
      return;
    await run(async () => {
      setOpening(true);
      try {
        const value = await client.read(id);
        if (mounted.current) {
          if (chatOpenRef.current && draftRef.current?.id !== value.id) freshChat();
          open(value);
        }
      } catch {
        if (mounted.current)
          setStatus('下書きを開けませんでした。現在の編集はこの画面に残っています。');
      } finally {
        if (mounted.current) setOpening(false);
      }
    });
  }
  /** Fills an empty body with a template's headings and puts the cursor under the first one. */
  const templateCursor = useRef<number | null>(null);
  function applyTemplate(template: WritingTemplate, draftId: string, topicTag?: string) {
    cancelAutosave();
    pendingFormat.current = null;
    setText((t) => (t.body.trim() ? t : { ...t, body: template.body }));
    // Choosing another template after the topic's forgets the topic's tag again.
    rememberTopic(draftId, topicTag ?? null);
    templateCursor.current = template.body.indexOf('\n\n') + 2;
  }
  // The body editor mirrors the new text in its own effect, which runs before this one.
  useEffect(() => {
    const at = templateCursor.current;
    if (at === null || !bodyRef.current) return;
    templateCursor.current = null;
    bodyRef.current.select(at, at);
  }, [text.body]);
  async function create(start?: { template: WritingTemplate; topicTag?: string }) {
    if (!writable || lock.current || publicationLock.current || deletionOpen || !maySwitch())
      return;
    await run(async () => {
      setOpening(true);
      setStatus('新しい下書きを作成しています…');
      try {
        const value = await client.createEmpty();
        if (mounted.current) {
          remember(value);
          open(value);
          if (start) applyTemplate(start.template, value.id, start.topicTag);
        }
      } catch {
        if (mounted.current) {
          setListError(true);
          setStatus(
            '作成結果を確認できませんでした。一覧を更新して確認してください。現在の編集は残っています。',
          );
        }
      } finally {
        if (mounted.current) setOpening(false);
      }
    }, true);
  }
  async function save(): Promise<EditorDraft | null> {
    if (
      !writable ||
      !draft ||
      !dirty ||
      invalid ||
      deletionOpen ||
      (ordinary && (problem || compositionRef.current))
    )
      return null;
    const snapshot = { ...draft, ...text };
    let saved: EditorDraft | null = null;
    await run(async () => {
      setStatus('送信した内容を保存しています…');
      setSaving(true);
      try {
        const value = await client.save(snapshot);
        if (!mounted.current) return;
        saved = value;
        setDraft(value);
        remember(value);
        setLatest(null);
        setProblem(false);
        setAutosavePaused(false);
        setStatus(
          same(currentText.current, snapshot)
            ? '下書きを保存しました。'
            : '送信した版を保存しました。新しい変更はまだ未保存です。',
        );
      } catch {
        if (mounted.current) {
          setProblem(true);
          setAutosavePaused(true);
          setLatest(null);
          setStatus('保存結果を確認できませんでした。手元の編集はこの画面に残っています。');
        }
      } finally {
        if (mounted.current) setSaving(false);
      }
    }, true);
    return saved;
  }
  useEffect(() => {
    if (
      !ordinary ||
      !draft ||
      !dirty ||
      invalid ||
      composing ||
      opening ||
      busy ||
      publicationBusy ||
      publicationUncertain ||
      mediaUncertain ||
      deletion !== 'idle' ||
      problem ||
      autosavePaused ||
      !writable
    )
      return;
    setAutosaveQueued(true);
    autosaveTimer.current = window.setTimeout(() => {
      autosaveTimer.current = undefined;
      setAutosaveQueued(false);
      if (!mounted.current || lock.current || publicationLock.current || compositionRef.current)
        return;
      void save();
    }, 2000);
    return cancelAutosave;
  }, [
    ordinary,
    draft,
    text,
    dirty,
    invalid,
    composing,
    opening,
    busy,
    publicationBusy,
    publicationUncertain,
    mediaUncertain,
    deletion,
    problem,
    autosavePaused,
    writable,
  ]);
  async function inspect() {
    if (!draft) return;
    const id = draft.id;
    await run(async () => {
      setStatus('保存済みの版を確認しています…');
      try {
        const value = await client.read(id);
        if (mounted.current) {
          setLatest(value);
          setStatus('保存済みの版を表示しました。手元の編集と比べてください。');
        }
      } catch {
        if (mounted.current)
          setStatus(
            deletion === 'unknown'
              ? '保存済みの版を確認できませんでした。削除済みとは判断できません。手元の文章は残しています。'
              : '保存済みの版を確認できませんでした。手元の編集は残っています。接続やログイン状態を確認してください。',
          );
      }
    });
  }
  function rebase() {
    if (!latest || busy || publicationLock.current) return;
    setDraft(latest);
    remember(latest);
    setLatest(null);
    setProblem(false);
    // Acknowledgement loss/conflicts require a deliberate save after readback.
    // Rebasing must not silently overwrite the version the user just inspected.
    setAutosavePaused(true);
    setDeletion('idle');
    setStatus(
      deletion === 'unknown'
        ? '保存済みの版を基準にしました。手元の文章は保持しています。削除にはもう一度確認が必要です。'
        : same(currentText.current, latest)
          ? '保存済みの版と一致しています。保存を確認しました。'
          : '手元の編集を保持し、保存の基準を更新しました。次の保存で、確認した版を置き換えます。',
    );
  }
  function askDelete() {
    if (
      !ordinary ||
      !draft ||
      lock.current ||
      publicationLock.current ||
      compositionRef.current ||
      problem ||
      deletion !== 'idle'
    )
      return;
    cancelAutosave();
    setLatest(null);
    setDeletion('confirm');
  }
  function cancelDelete() {
    if (deletion !== 'confirm' || lock.current) return;
    setDeletion('idle');
    requestAnimationFrame(() => deleteButton.current?.focus());
  }
  async function remove() {
    if (!ordinary || !draft || deletion !== 'confirm' || lock.current || publicationLock.current)
      return;
    const snapshot = draft;
    await run(async () => {
      setDeletion('pending');
      setStatus('下書きの削除結果を確認しています…');
      try {
        await client.delete(snapshot.id, snapshot.version);
      } catch {
        if (mounted.current) {
          setDeletion('unknown');
          setLatest(null);
          setStatus(
            '削除結果を確認できませんでした。手元の文章は残しています。再削除せず、保存済みの版を確認してください。',
          );
        }
        return;
      }
      if (!mounted.current) return;
      focusAfterDelete.current = true;
      if (chatOpenRef.current) freshChat();
      setDraft(null);
      setText({ title: '', body: '' });
      setLatest(null);
      setProblem(false);
      setPreview(false);
      setDeletion('idle');
      setList((rows) => rows.filter((row) => row.id !== snapshot.id));
      setStatus('下書きを削除しました。公開済みの記事は変更していません。');
      try {
        const rows = await client.list();
        if (!mounted.current) return;
        if (rows.some((row) => row.id === snapshot.id)) throw Error('Inconsistent draft list');
        setList(rows);
        setListError(false);
      } catch {
        if (mounted.current) setListError(true);
      }
    }, true);
  }
  function startComposition() {
    cancelAutosave();
    pendingFormat.current = null;
    compositionRef.current = true;
    setComposing(true);
  }
  function endComposition() {
    compositionRef.current = false;
    setComposing(false);
  }
  function format(tool: MarkdownTool) {
    const area = bodyRef.current;
    if (!area || editingLocked || preview || compositionRef.current) return;
    const source = currentText.current.body;
    const selection = area.selection();
    if (!selection || area.text() !== textareaText(source)) return;
    const result = formatMarkdown(source, tool, selection.start, selection.end);
    if (!result) {
      setStatus('文字の選択位置を確認して、もう一度操作してください。');
      return;
    }
    cancelAutosave();
    pendingFormat.current = result;
    setText((t) => ({ ...t, body: result.body }));
  }
  const aiMemoCount = useMemo(() => findAiMemos(text.body).length, [text.body]);
  const photoMarkers = useMemo(() => findPhotoMarkers(text.body), [text.body]);
  function removeMemos() {
    if (editingLocked || compositionRef.current) return;
    cancelAutosave();
    pendingFormat.current = null;
    setText((t) => ({ ...t, body: removeAiMemos(t.body) }));
    setStatus(
      ordinary
        ? 'AIメモを消しました。自動で保存します。'
        : 'AIメモを消しました。保存すると反映されます。',
    );
  }
  /** Official embed HTML (Google マップ・Instagram・YouTube) becomes one URL line; raw HTML is not shown. */
  function pasteEmbed(text: string) {
    const line = embedLineFromPaste(text);
    const area = bodyRef.current;
    if (!line || !area || editingLocked || compositionRef.current) return false;
    const selection = area.selection();
    const value = area.text();
    if (!selection || value === null) return false;
    const result = insertOwnLine(value, selection.start, selection.end, line);
    cancelAutosave();
    pendingFormat.current = result;
    setText((t) => ({ ...t, body: result.body }));
    return true;
  }
  /**
   * A pasted screenshot or dropped image is saved like 「画像を選ぶ」 and its line goes where it was
   * put, as in Zenn・GitHub (#351). Until it is saved the picture itself (a local object URL; nothing
   * is sent for it) and a spinner mark the place, so autosave never writes a half-made line; a
   * refusal or failure leaves the body as it was.
   */
  function pasteFiles(files: File[], at: number) {
    const media = mediaRef.current;
    const area = bodyRef.current;
    if (!media || !area || editingLocked || preview || compositionRef.current) return false;
    setPasteError('');
    if (files.some((f) => f.type !== 'image/png' && f.type !== 'image/jpeg')) {
      setPasteError('JPEGかPNGの画像だけ入れられます。');
      return true;
    }
    const refused = media.refusal(files.length);
    if (refused) {
      setPasteError(refused);
      return true;
    }
    const previews = files.map((file) => URL.createObjectURL(file));
    const tokens = files.map((_, i) => area.markUpload(at, previews[i]));
    void (async () => {
      for (const [i, file] of files.entries()) {
        const result = await (mediaRef.current?.attach(file) ??
          Promise.resolve({ reason: '画像を保存できませんでした。' }));
        const field = bodyRef.current;
        const place = field?.takeUpload(tokens[i]) ?? null;
        URL.revokeObjectURL(previews[i]);
        if (!mounted.current) {
          previews.slice(i + 1).forEach((url) => URL.revokeObjectURL(url));
          return;
        }
        if ('reason' in result) {
          setPasteError(result.reason);
          continue;
        }
        const value = field?.text() ?? null;
        if (!field || place === null || value === null) continue;
        const selection = field.selection();
        const line = `![画像](${result.path})`;
        const inserted = insertOwnLine(value, place, place, line);
        cancelAutosave();
        // Move the cursor past the image only if it was still waiting where the image was put.
        pendingFormat.current =
          selection && selection.start === place && selection.end === place ? inserted : null;
        setText((t) => ({ ...t, body: inserted.body }));
      }
    })();
    return true;
  }
  /**
   * 「/SVG の図」：選んだ .svg の文を、カーソルの所に図の塊として入れる（公開記事と同じ上限）。
   * 中身は送らず、この端末で読むだけ。図の安全な描き方は表示の側（SvgFigure）が受け持つ。
   */
  async function insertSvgFile(file: File) {
    setPasteError('');
    if (file.size > SVG_FIGURE_MAX_BYTES) {
      setPasteError(`SVG の図は 1 つ ${SVG_FIGURE_MAX_BYTES / 1024}KB までです。`);
      return;
    }
    const source = (await file.text()).replace(/\r\n?/g, '\n').trim();
    if (!/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!doctype\s+svg[^>]*>\s*)?<svg[\s>]/i.test(source)) {
      setPasteError('SVG のファイルを選んでください。');
      return;
    }
    const field = bodyRef.current;
    const value = field?.text() ?? null;
    const selection = field?.selection() ?? null;
    if (!field || value === null || editingLocked || preview) return;
    const at = selection?.start ?? value.length;
    const inserted = insertOwnLine(value, at, selection?.end ?? at, source);
    cancelAutosave();
    pendingFormat.current = inserted;
    setText((t) => ({ ...t, body: inserted.body }));
  }
  /** 「/AI に…」：会話の欄を開いて、頼みを送る。スマホと記事の全画面では会話の欄を見せる。 */
  function askAi(request: AskAi) {
    setChatOpen(true);
    setChatView('both');
    setChatRequest((now) => ({ id: (now?.id ?? 0) + 1, prompt: askPrompt(request) }));
  }
  // The title wraps and grows with its lines, like Zenn・note, so a long title can be reread
  // whole on a phone instead of being cut at the right edge (#281).
  const titleValue = text.title;
  useLayoutEffect(() => {
    const area = titleRef.current;
    if (!area) return;
    const fit = () => {
      area.style.height = 'auto';
      const style = getComputedStyle(area);
      const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      area.style.height = `${area.scrollHeight + borders}px`;
    };
    fit();
    addEventListener('resize', fit);
    return () => removeEventListener('resize', fit);
  }, [titleValue, draft?.id]);
  useLayoutEffect(() => {
    const selection = pendingFormat.current;
    if (!selection) return;
    pendingFormat.current = null;
    const area = bodyRef.current;
    if (
      !area ||
      opening ||
      preview ||
      compositionRef.current ||
      text.body !== selection.body ||
      area.text() !== textareaText(selection.body)
    )
      return;
    area.select(selection.start, selection.end);
  });
  return (
    <div className={'draft-editor' + (ordinary ? ' draft-editor--ordinary' : '')}>
      {/* 「このお題で書く」 on the top page arrives as ?start=topic: one new draft, once. */}
      {ordinary && writable && !draft && (status === LIST_READY || status === LIST_EMPTY) && (
        <TopicStarter onStart={(template, tag) => void create({ template, topicTag: tag })} />
      )}
      {ordinary && writable && (
        <ChatRoute
          chatOpen={chatOpen}
          draftId={draft?.id ?? null}
          latest={latestSession}
          onOpen={openSession}
          onNew={startNewSession}
        />
      )}
      {!ordinary && (
        <>
          <a className="editor-skip" href="#editor-main">
            編集エリアへ移動
          </a>
          <header className="editor-header">
            <div className="editor-brand">
              <span aria-hidden="true" />
              <div>
                Kobe Student Hub<small>書きながら、経験を言葉に。</small>
              </div>
            </div>
            <span className="editor-local-badge">ローカル編集検証</span>
          </header>
          <div className="editor-local-notice">
            架空のアカウントを使ったローカル専用画面です。実際の学校ログイン・本番の投稿は利用できません。
          </div>
        </>
      )}
      {/* Zenn・note keep 記事の管理 (the list) and the writing screen apart: the ordinary page
          shows one or the other. The list stays in the DOM while writing so its state survives. */}
      <div
        className={
          'editor-layout' +
          (ordinary ? (draft ? ' editor-layout--writing' : ' editor-layout--manage') : '') +
          (chatOpen ? ' editor-layout--chat' : '')
        }
        data-view={chatOpen ? view : undefined}
      >
        {chatOpen && (
          <>
            {/* Phones show one pane at a time; the dot says the article grew while away. */}
            {/* PC: 会話と記事を並べる見方と、全部を 1 枚に並べるキャンバス（DECISIONS 2026-12-10）。 */}
            <div className="chat-views" role="group" aria-label="見方">
              <Button
                aria-pressed={view !== 'canvas'}
                onClick={() => {
                  setFromCanvas(false);
                  setChatView('both');
                }}
              >
                <Icon name="columns" size={16} />
                会話と記事
              </Button>
              <Button
                aria-pressed={view === 'canvas'}
                onClick={() => {
                  setFromCanvas(false);
                  setChatView('canvas');
                }}
              >
                <Icon name="canvas" size={16} />
                キャンバス
              </Button>
            </div>
            <div className="chat-tabs" role="group" aria-label="表示する欄">
              <Button aria-pressed={chatView !== 'article'} onClick={() => setChatView('both')}>
                会話
              </Button>
              <Button
                aria-pressed={chatView === 'article'}
                onClick={() => {
                  setChatView('article');
                  setArticleFresh(false);
                }}
              >
                記事
                {articleFresh && <span className="chat-tab-dot" aria-label="更新あり" />}
              </Button>
            </div>
            <ChatPane
              key={chatKey}
              client={chatClient}
              fetcher={fetcher}
              draftId={draft?.id ?? null}
              savedAt={draft?.updatedAt ?? null}
              ensureDraft={ensureChatDraft}
              article={(again) => {
                const now = currentText.current;
                const base = again && aiReview && same(now, aiReview.after) ? aiReview.before : now;
                return { title: base.title, tags: chatTags, body: base.body };
              }}
              disabled={!writable || editingLocked || publicationBusy || deletionOpen}
              onAnswer={applyChatTurn}
              onTurns={onChatTurns}
              expanded={chatView === 'chat'}
              onToggleExpand={() => setChatView((v) => (v === 'chat' ? 'both' : 'chat'))}
              request={chatRequest}
              onState={setChatState}
              sessions={
                ordinary
                  ? {
                      current: draft?.id ?? null,
                      onOpen: (id) => void openSession(id),
                      onNew: () => void startNewSession(),
                    }
                  : undefined
              }
              onRestore={(turn) => {
                if (!applyChatTurn(turn, false))
                  setStatus('今は記事に戻せません。少し待ってからもう一度お試しください。');
              }}
            />
            {view === 'canvas' && (
              <Suspense
                fallback={
                  <div className="chat-canvas chat-canvas--loading" role="status">
                    キャンバスを読み込んでいます…
                  </div>
                }
              >
                <ChatCanvas
                  key={chatKey}
                  client={chatClient}
                  draftId={draft?.id ?? null}
                  turns={chatTurns}
                  article={text}
                  sending={chatState.sending}
                  busy={
                    chatState.sending !== null ||
                    !writable ||
                    editingLocked ||
                    publicationBusy ||
                    deletionOpen
                  }
                  limited={chatState.limited}
                  onContinue={(parentId, prompt) =>
                    setChatRequest((now) => ({ id: (now?.id ?? 0) + 1, prompt, parentId }))
                  }
                  ownPrompt={(turnId, ask) => ownAiBranchPrompt(draft?.id ?? '', turnId, ask)}
                  onOpenArticle={() => {
                    setFromCanvas(true);
                    setChatView('article');
                    setArticleFresh(false);
                  }}
                />
              </Suspense>
            )}
          </>
        )}
        <aside
          className="editor-sidebar"
          aria-label="自分の下書き"
          hidden={(ordinary && Boolean(draft)) || chatOpen}
        >
          {ordinary && <Breadcrumbs items={[...MY_PAGE_TRAIL, { label: '記事の管理' }]} />}
          <div className="editor-side-heading">
            {ordinary ? (
              <h2 ref={manageHeading} tabIndex={-1}>
                記事の管理
              </h2>
            ) : (
              <h1>下書き</h1>
            )}
            <span>本人だけに表示</span>
          </div>
          {ordinary && (
            <nav className="editor-manage-tabs" aria-label="記事の種類">
              {showPublished ? (
                <>
                  <Link to="/drafts">下書き</Link>
                  <span aria-current="page">公開中</span>
                </>
              ) : (
                <>
                  <span aria-current="page">下書き</span>
                  <Link to="/drafts?tab=published">公開中</Link>
                </>
              )}
            </nav>
          )}
          {showPublished && <div className="editor-manage-published">{publishedPanel}</div>}
          {/* The draft list stays mounted behind 公開中 so its state and focus targets survive. */}
          <div className="editor-manage-drafts" hidden={showPublished}>
            <div className="editor-new-row">
              {ordinary && writable && (
                <Button
                  className="editor-primary editor-new editor-new-chat"
                  disabled={busy || publicationBusy || deletionOpen}
                  onClick={() => setChatOpen(true)}
                >
                  <Icon name="sparkle" size={16} />
                  AI と話して書く
                </Button>
              )}
              {writable && (
                <Button
                  ref={newDraftButton}
                  aria-label="新しい下書き"
                  className={ordinary ? 'editor-new' : 'editor-primary editor-new'}
                  disabled={busy || publicationBusy || deletionOpen}
                  onClick={() => void create()}
                >
                  ＋ 新しい下書き
                </Button>
              )}
            </div>
            <div className="editor-list-heading">
              {/* The 「下書き」 tab already names this list; the heading stays for screen readers (原則1). */}
              <h2 className={ordinary ? 'sr-only' : undefined}>保存した下書き</h2>
              {(!ordinary || listError) && (
                <Button
                  className="editor-link-button"
                  disabled={busy || publicationBusy || deletion === 'confirm'}
                  onClick={() => void refresh()}
                >
                  一覧を更新
                </Button>
              )}
            </div>
            {listError && (
              <p className="editor-list-error" role="alert">
                一覧を読み込めない、または更新が必要です。
                {ordinary && !draft ? '一覧を更新してください。' : '編集内容は消えていません。'}
              </p>
            )}
            <ul className="editor-draft-list">
              {list.map((item) => (
                <li key={item.id}>
                  {/* The name is the title alone; the date and version are a description, so the
                    visible words and the accessible name never disagree (WCAG 2.5.3). */}
                  <Button
                    disabled={busy || publicationBusy || deletionOpen}
                    aria-current={draft?.id === item.id ? 'true' : undefined}
                    aria-describedby={'draft-stamp-' + item.id}
                    onClick={() => void choose(item.id)}
                  >
                    <span>{item.title || '無題の下書き'}</span>
                    <small id={'draft-stamp-' + item.id} aria-hidden="true">
                      {/* The version number only matters to the lab's conflict checks; students
                        see the date, like Zenn・note (原則1). */}
                      {stamp(item.updatedAt)}
                      {ordinary ? '' : ` · 版 ${item.version}`}
                      {agentDrafts?.agentDraftIds.includes(item.id)
                        ? ' · AIエージェントが作成'
                        : ''}
                      {projectOf(item.id) && (
                        <span
                          className="editor-draft-project"
                          aria-label={`作品「${projectName(projectOf(item.id)!)}」の制作日誌に入る予定`}
                        >
                          <JournalIcon />
                          {projectName(projectOf(item.id)!)}
                        </span>
                      )}
                    </small>
                  </Button>
                </li>
              ))}
            </ul>
            {/* The status line announces the first read; the rows only hold the list's place. */}
            {!list.length && !listError && status === LIST_LOADING && (
              <LoadingSkeleton shape="rows" label="" announce={false} />
            )}
            {!list.length && !busy && !listError && status !== LIST_LOADING && (
              <p className="editor-list-empty">保存した下書きはまだありません。</p>
            )}
            {(!ordinary || list.length >= 20) && (
              <p className="editor-list-limit">更新が新しい20件まで表示します。</p>
            )}
            {/* The ordinary page says 「本人だけに表示」 in the heading and keeps publishing behind
              the 「公開する」 button beside the save state (#230), so this note is the lab's only. */}
            {!ordinary && (
              <div className="editor-publish-note">
                <h2>公開について</h2>
                <p>
                  確認した保存済みの版だけを、ローカル内で試験公開できます。本番への公開ではありません。
                </p>
              </div>
            )}
          </div>
        </aside>
        <EditorRegion
          className="editor-main"
          id="editor-main"
          tabIndex={-1}
          hidden={showPublished && !draft}
        >
          {ordinary && draft && (
            <div className="editor-writing-nav">
              <Button
                className="editor-link-button editor-back"
                disabled={busy || publicationBusy || deletionOpen}
                onClick={leave}
              >
                ← 記事の管理
              </Button>
              <span className="editor-writing-nav-end">
                {writable && !chatOpen && (
                  <Button
                    className="editor-link-button editor-chat-open"
                    disabled={busy || publicationBusy || deletionOpen}
                    onClick={() => setChatOpen(true)}
                  >
                    <Icon name="sparkle" size={16} />
                    AI と話す
                  </Button>
                )}
                {chatOpen && (
                  <Button
                    className="chat-icon-button chat-full-toggle"
                    aria-label={
                      chatView === 'article'
                        ? fromCanvas
                          ? 'キャンバスに戻る'
                          : '記事を元の幅に戻す'
                        : '記事を全画面にする'
                    }
                    aria-pressed={chatView === 'article'}
                    onClick={() =>
                      fromCanvas && chatView === 'article'
                        ? backToCanvas()
                        : setChatView((v) => (v === 'article' ? 'both' : 'article'))
                    }
                  >
                    <Icon name={chatView === 'article' ? 'shrink' : 'expand'} size={18} />
                  </Button>
                )}
                {writable && !chatOpen && (
                  <Button
                    className="editor-link-button"
                    aria-label="新しい下書き"
                    disabled={busy || publicationBusy || deletionOpen}
                    onClick={() => void create()}
                  >
                    ＋ 新しい下書き
                  </Button>
                )}
              </span>
            </div>
          )}
          <div className="editor-main-heading" hidden={ordinary && !draft}>
            <div>
              {!ordinary && <p className="editor-eyebrow">YOUR WORDS, YOUR PACE</p>}
              <h2>
                {!writable
                  ? '保存した下書きを読み返す'
                  : draft
                    ? '経験を、書き残そう。'
                    : 'まずは、ひとつの気づきから。'}
              </h2>
            </div>
            {draft && (
              <div className="editor-heading-actions">
                {/* AI の提案が入った直後などは、自動保存を待つ 2 秒の間も「未保存」と出ていた。保存を待っている・
                    送っている間は「保存中…」、保存できない状態（失敗・一時停止）のときだけ「未保存の変更あり」。 */}
                <span
                  className={
                    'editor-save-state ' +
                    (!dirty ? '' : autosaveQueued || saving ? 'is-saving' : 'is-dirty')
                  }
                >
                  {!dirty ? '保存済み' : autosaveQueued || saving ? '保存中…' : '未保存の変更あり'}
                </span>
                {/* Zenn・note keep 「公開する」 at the top right of the writing screen; the panel
                    with tags, summary and readers opens only after it is pressed (#230). */}
                {/* Zenn・note keep 「下書き保存」 small at the top right beside 「公開する」;
                    autosave does the usual work, so it stays quiet until there is a change (#278). */}
                {ordinary && writable && (
                  <Button
                    className="editor-save-now"
                    disabled={saveDisabled}
                    onClick={() => void save()}
                  >
                    下書きを保存
                  </Button>
                )}
                {ordinary && writable && (
                  <Button
                    ref={publishOpener}
                    className="editor-primary editor-publish-open"
                    disabled={busy || publicationBusy || deletionOpen}
                    onClick={() => setPublishRequest((n) => n + 1)}
                  >
                    公開する
                  </Button>
                )}
              </div>
            )}
          </div>
          <div
            className={
              'editor-status' +
              (ordinary &&
              (QUIET_STATUS.has(shownStatus) ||
                (writable && (status === LIST_READY || status === LIST_EMPTY)))
                ? ' sr-only'
                : '')
            }
            role="status"
            aria-live="polite"
          >
            {shownStatus}
          </div>
          {draft ? (
            <>
              {draftProject && (
                <p className="editor-draft-project-line">
                  <JournalIcon />
                  <span>
                    作品「{projectName(draftProject)}
                    」の制作日誌に入る予定です（初めて公開したとき。公開の確認で外せます）
                  </span>
                </p>
              )}
              {aiReview && (
                <AiChangeReview
                  by={aiReview.speaker === 'own' ? aiReview.by : null}
                  before={aiReview.before}
                  after={aiReview.after}
                  disabled={editingLocked}
                  onKeep={() => setAiReview(null)}
                  onUndo={undoAiChange}
                />
              )}
              <section className="editor-writing-card" aria-label="下書きの編集">
                <div className="editor-title-head">
                  {/* Zenn・note show the title as the page's big first line with no field label;
                      the label stays for assistive technology (#230). */}
                  <label
                    className={'editor-title-label' + (ordinary ? ' sr-only' : '')}
                    htmlFor="draft-title"
                  >
                    タイトル
                  </label>
                  {/* The writing screen shows the count only near the limit, like X; until then
                      it stays for assistive technology and never collides with the focus ring (#279). */}
                  <small
                    id="draft-title-count"
                    className={
                      ordinary && Array.from(text.title).length < TITLE_COUNT_SHOWN_FROM
                        ? 'sr-only'
                        : undefined
                    }
                  >
                    {Array.from(text.title).length}/200文字
                  </small>
                </div>
                {/* A one-line value shown wrapped: Enter never adds a line break and pasted
                    line breaks become spaces, so the saved title stays one line (#281). */}
                <textarea
                  id="draft-title"
                  aria-describedby="draft-title-count"
                  disabled={editingLocked}
                  ref={titleRef}
                  className="editor-title"
                  rows={1}
                  value={text.title}
                  maxLength={400}
                  placeholder={ordinary ? 'タイトル' : 'たとえば、初めてのチーム制作で学んだこと'}
                  onCompositionStart={startComposition}
                  onCompositionEnd={endComposition}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229
                    )
                      event.preventDefault();
                  }}
                  onChange={(event) => {
                    cancelAutosave();
                    pendingFormat.current = null;
                    typedAt.current = Date.now();
                    const title = event.target.value.replace(/\r\n?|\n/g, ' ');
                    setText((t) => ({ ...t, title }));
                  }}
                />
                {chatOpen && writable && !preview && (
                  <TitleIdeas
                    ask={aiAsk}
                    title={text.title}
                    body={text.body}
                    disabled={editingLocked || composing || busy || publicationBusy}
                    onPick={(title) => {
                      cancelAutosave();
                      pendingFormat.current = null;
                      setText((t) => ({ ...t, title }));
                      setStatus(`題を「${title}」にしました。`);
                    }}
                  />
                )}
                {chatOpen && chatTags.length > 0 && (
                  <div className="chat-article-tags" role="group" aria-label="タグ">
                    {chatTags.map((tag) => (
                      <span key={tag}>
                        {tag}
                        <Button
                          className="chat-icon-button"
                          aria-label={`タグ「${tag}」を外す`}
                          disabled={editingLocked}
                          onClick={() => setChatTags((now) => now.filter((t) => t !== tag))}
                        >
                          ×
                        </Button>
                      </span>
                    ))}
                  </div>
                )}
                {ordinary && writable && !chatOpen && !preview && !text.body.trim() && (
                  <TemplatePicker
                    disabled={editingLocked || composing || busy || publicationBusy}
                    onPick={(template, topicTag) => applyTemplate(template, draft.id, topicTag)}
                  />
                )}
                {ordinary && writable && !chatOpen && !preview && !text.body.trim() && (
                  <AiDraftStarter
                    key={'ai-' + draft.id}
                    ask={aiAsk}
                    disabled={editingLocked || composing || busy || publicationBusy}
                    onDraft={applyAiDraft}
                  />
                )}
                <div className="editor-tabs" aria-label="表示の切り替え">
                  <Button
                    disabled={composing || (ordinary && editingLocked)}
                    aria-pressed={!preview}
                    onClick={() => {
                      if (compositionRef.current) return;
                      pendingFormat.current = null;
                      setPreview(false);
                    }}
                  >
                    編集
                  </Button>
                  <Button
                    disabled={composing || (ordinary && editingLocked)}
                    aria-pressed={preview}
                    onClick={() => {
                      if (compositionRef.current) return;
                      pendingFormat.current = null;
                      setPreview(true);
                    }}
                  >
                    プレビュー
                  </Button>
                </div>
                {/* #302: the agent's 「（AIメモ：…）」 is a note to the author; without this the
                    owner deleted it by hand before every publication. Removing goes through the
                    usual edit → autosave path, so nothing is saved that the author cannot see. */}
                {aiMemoCount > 0 && (
                  <div className="editor-ai-memo" role="note">
                    <p>
                      本文に AI のメモ「（AIメモ：…）」が{aiMemoCount}
                      件あります。読者向けの文ではないので、公開前に消してください。
                    </p>
                    <Button disabled={editingLocked || composing} onClick={removeMemos}>
                      AIメモを消す
                    </Button>
                  </div>
                )}
                {preview ? (
                  <div className="editor-preview" aria-label="Markdownプレビュー">
                    <h3>{text.title || '無題の下書き'}</h3>
                    <div ref={previewBodyRef}>
                      <PreviewBoundary>
                        <MarkdownRenderer
                          body={text.body}
                          privateMedia={{ fetcher, scopeKey: csrfToken }}
                        />
                      </PreviewBoundary>
                    </div>
                    {!text.body && (
                      <p className="editor-muted">本文を書くと、ここに表示されます。</p>
                    )}
                    {/* #271: operator-only; renders nothing unless the server answers 200. */}
                    {ordinary && (
                      <EditorialReview
                        key={'editorial-' + draft.id}
                        draftId={draft.id}
                        csrfToken={csrfToken}
                      />
                    )}
                    {/* #274: operator-only passage comments; nothing unless the server answers 200. */}
                    {ordinary && (
                      <EditorialMarks
                        key={'marks-' + draft.id}
                        draftId={draft.id}
                        csrfToken={csrfToken}
                        target={previewBodyRef}
                      />
                    )}
                  </div>
                ) : (
                  <>
                    <div className="editor-format" aria-label="Markdown補助">
                      {FORMAT_TOOLS.map(({ tool, label, icon }) => (
                        <Button
                          key={tool}
                          aria-label={label}
                          title={label}
                          disabled={editingLocked || composing}
                          onPointerDown={(event) => {
                            // Keeps the body's selection; during a conversion it also keeps the
                            // focus so the button never commits the composition (C25 acceptance 3).
                            event.preventDefault();
                          }}
                          onClick={() => format(tool)}
                        >
                          {icon}
                        </Button>
                      ))}
                      <Button
                        className="editor-format-insert"
                        aria-label="ブロックを入れる"
                        title="ブロックを入れる（/）"
                        disabled={editingLocked || composing}
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={() => bodyRef.current?.openSlash()}
                      >
                        {INSERT_ICON}
                      </Button>
                      <Button
                        className="editor-format-raw"
                        aria-label="Markdown を見る"
                        title="Markdown を見る"
                        aria-pressed={rawMarkdown}
                        disabled={composing}
                        onPointerDown={(event) => event.preventDefault()}
                        onClick={toggleRaw}
                      >
                        {MARKDOWN_ICON}
                      </Button>
                      {/* The ordinary page names the body 「Markdown本文」 already, so the hint
                          appears only while a conversion blocks the buttons (原則1). */}
                      {(composing || !ordinary) && (
                        <span>
                          {composing
                            ? '文字の変換を確定してから操作してください'
                            : 'Markdownで書けます'}
                        </span>
                      )}
                    </div>
                    {/* Like the title, the body is named for screen readers only; the placeholder
                        and toolbar already show where to write (原則1、型: Zenn・note). */}
                    <span
                      id="draft-body-label"
                      className={'editor-body-label' + (ordinary ? ' sr-only' : '')}
                    >
                      Markdown本文
                    </span>
                    <React.Suspense
                      fallback={
                        <div className="editor-body editor-body--loading" aria-hidden="true" />
                      }
                    >
                      <BodyEditor
                        key={draft.id}
                        ref={bodyRef}
                        id="draft-body"
                        labelledBy="draft-body-label"
                        disabled={editingLocked}
                        value={text.body}
                        placeholder={
                          '試したこと、うまくいかなかったこと、次にやってみたいこと。\n\nあなたの経験を、自分の言葉で。'
                        }
                        onCompositionStart={startComposition}
                        onCompositionEnd={endComposition}
                        onPaste={pasteEmbed}
                        onFiles={pasteFiles}
                        onBold={() => format('bold')}
                        onPickImage={() => imagePicker.current?.click()}
                        onPickSvg={() => svgPicker.current?.click()}
                        onAskAi={ordinary && writable ? askAi : undefined}
                        raw={rawMarkdown}
                        onToggleRaw={toggleRaw}
                        onChange={(body) => {
                          cancelAutosave();
                          pendingFormat.current = null;
                          typedAt.current = Date.now();
                          setText((t) => ({ ...t, body }));
                        }}
                      />
                    </React.Suspense>
                    {/* 「/画像」 opens this picker; the image goes where the cursor is, like a paste. */}
                    <input
                      ref={imagePicker}
                      type="file"
                      accept="image/jpeg,image/png"
                      multiple
                      hidden
                      aria-hidden="true"
                      tabIndex={-1}
                      onChange={(event) => {
                        const files = Array.from(event.target.files ?? []);
                        event.target.value = '';
                        if (!files.length) return;
                        const at = bodyRef.current?.selection()?.start ?? text.body.length;
                        pasteFiles(files, at);
                      }}
                    />
                    <input
                      ref={svgPicker}
                      type="file"
                      accept=".svg,image/svg+xml"
                      hidden
                      aria-hidden="true"
                      tabIndex={-1}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        event.target.value = '';
                        if (file) void insertSvgFile(file);
                      }}
                    />
                    {pasteError && (
                      <p className="editor-paste-error" role="alert">
                        <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14">
                          <path
                            d="M8 1.5 15 14H1zM8 6v4M8 11.5v1"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                          />
                        </svg>
                        {pasteError}
                      </p>
                    )}
                  </>
                )}
                {/* The size matters only near the limit, so the ordinary page shows it from
                    200 KiB; going over is still a visible alert (原則1・4). */}
                {(!ordinary || bytes >= 200 * 1024) && (
                  <div className="editor-writing-footer">
                    <span>本文の容量 {(bytes / 1024).toFixed(1)}/256 KiB</span>
                    {!ordinary && <span>画像・Mermaidは未対応</span>}
                  </div>
                )}
              </section>
              {invalid && (
                <p role="alert" className="editor-error">
                  {invalid}
                </p>
              )}
              {/* Autosave is the normal case and the 「保存済み」 badge already shows it, so the
                  ordinary page keeps the manual save at the top right and this bar speaks only
                  when saving stopped or is not allowed (原則1・4・6, #278). */}
              {ordinary ? (
                (!writable || autosavePaused) && (
                  <div className="editor-save-bar">
                    {!writable ? (
                      <p>年度の登録により、いまは保存できません。</p>
                    ) : (
                      <p>
                        自動保存を停止しています。保存済みの版を確認してから、手動で保存してください。
                      </p>
                    )}
                  </div>
                )
              ) : (
                <div className="editor-save-bar">
                  {!writable ? (
                    <p>年度の登録により、いまは保存できません。</p>
                  ) : (
                    <p>
                      自動保存はありません。変更後は保存してください。
                      <br />
                      <small>未保存の文章は、タブを閉じると失われる場合があります。</small>
                    </p>
                  )}
                  <Button
                    className="editor-primary"
                    disabled={saveDisabled}
                    onClick={() => void save()}
                  >
                    下書きを保存
                  </Button>
                </div>
              )}
              {/* The writing card holds only the title and the body; the helpers sit below the
                  writing card, outside the text (#230 ②). */}
              {ordinary && draft && writable && (
                <section className="editor-helpers" aria-labelledby="editor-helpers-heading">
                  <h3 id="editor-helpers-heading">書くのを助ける道具</h3>

                  <ShopReviewGuide
                    disabled={editingLocked || composing || busy || publicationBusy}
                    onInsert={() => {
                      cancelAutosave();
                      setText((t) => ({ ...t, body: withShopReviewTemplate(t.body) }));
                    }}
                  />

                  <AgentWritingPanel
                    key={'agent-' + draft.id}
                    current={text}
                    disabled={editingLocked || composing || busy || publicationBusy}
                    onApply={applyAgentArticle}
                    canUndo={beforeAgent?.draftId === draft.id}
                    onUndo={undoAgentArticle}
                  />

                  <MediaAttachments
                    ref={mediaRef}
                    key={draft.id + csrfToken}
                    kind="articles"
                    draft={draft}
                    csrfToken={csrfToken}
                    fetcher={fetcher}
                    disabled={workBusy || publicationBusy || editingLocked}
                    onBusy={onMediaBusy}
                    onUncertain={onMediaUncertain}
                    onInsert={(value) => {
                      cancelAutosave();
                      setText((t) => ({ ...t, body: t.body + value }));
                    }}
                    markers={photoMarkers}
                    onPlace={(marker, path) => {
                      cancelAutosave();
                      setText((t) => ({ ...t, body: placeAtMarker(t.body, marker, path) }));
                    }}
                  />
                </section>
              )}
              {writable && (
                <PublicationComposer
                  surface={ordinary ? 'ordinary' : 'lab'}
                  key={draft.id}
                  draft={draft}
                  csrfToken={csrfToken}
                  fetcher={fetcher}
                  dirty={dirty}
                  parentBusy={busy || opening || (ordinary && (deletionOpen || problem))}
                  canStart={canPublishStart}
                  onPending={onPublicationPending}
                  onUnsavedPreparation={onUnsavedPreparation}
                  onSuggestionUsed={onSuggestionUsed}
                  suggestionVolatile={agentSuggestionPending}
                  aiAsk={ordinary && writable ? aiAsk : undefined}
                  disclosureRevision={disclosureRevision}
                  presetTags={chatOpen ? chatTags : undefined}
                  onAiTitle={(title) => {
                    cancelAutosave();
                    setText((t) => ({ ...t, title }));
                  }}
                  openRequest={publishRequest}
                  onClosed={() => publishOpener.current?.focus()}
                  projectNotice={
                    draftProject && (
                      <AgentProjectNotice
                        project={draftProject}
                        csrfToken={csrfToken}
                        fetcher={fetcher}
                        disabled={busy || publicationBusy}
                        onRemoved={dropDraftProject}
                      />
                    )
                  }
                  suggested={
                    agentMetadata?.draftId === draft.id
                      ? agentMetadata.metadata
                      : mcpSuggestion(agentDrafts?.hints, draft.id)
                  }
                />
              )}
              {problem && (
                <section className="editor-recovery" role="alert" aria-label="保存結果の確認">
                  <h3>手元の編集を残して、保存済みの版を確認</h3>
                  <p>
                    保存が完了している場合や、別の画面で更新された場合があります。確認せずに繰り返し保存しないでください。
                  </p>
                  <Button disabled={busy || publicationBusy} onClick={() => void inspect()}>
                    保存済みの版を確認
                  </Button>
                </section>
              )}
              {latest && (
                <section className="editor-comparison" aria-label="保存済みの版">
                  <div>
                    <h3>保存済みの版 {latest.version}</h3>
                    <p>{stamp(latest.updatedAt)} 更新 · 手元の文章は書き換えていません。</p>
                  </div>
                  <label htmlFor="saved-title">保存済みタイトル</label>
                  <input id="saved-title" readOnly value={latest.title} />
                  <label htmlFor="saved-body">保存済み本文</label>
                  <textarea id="saved-body" readOnly value={latest.body} />
                  <p>
                    {deletion === 'unknown'
                      ? '確認した版を基準にすると、手元の編集を保ったまま保存・削除の操作を再開できます。削除にはもう一度確認が必要です。'
                      : '確認した版を基準にすると、手元の編集を保ったまま再保存できます。次の保存で、この版を置き換えます。'}
                  </p>
                  <Button disabled={busy || publicationBusy} onClick={rebase}>
                    確認した版を基準にする
                  </Button>
                </section>
              )}
              {ordinary && (
                <section className="editor-draft-management" aria-label="下書きの整理">
                  {deletion === 'idle' ? (
                    <>
                      <Button
                        ref={deleteButton}
                        className="editor-delete"
                        disabled={busy || publicationBusy || composing || problem}
                        onClick={askDelete}
                      >
                        この下書きを削除
                      </Button>
                      <p>下書きだけを削除します。公開済みの記事は残ります。</p>
                    </>
                  ) : deletion === 'unknown' ? (
                    <div role="alert" aria-label="削除結果の確認">
                      <h3>削除結果を確認できませんでした</h3>
                      <p>
                        保存・再削除は止めています。手元の文章はこの画面に残しています。保存済みの版を取得できた場合は、確認した版を明示的に基準にしてから操作してください。
                      </p>
                      <p>
                        一覧にない場合や保存版を取得できない場合も、削除済みとは判断できません。この画面を離れると、手元の文章は失われます。
                      </p>
                      <Button disabled={busy} onClick={() => void inspect()}>
                        保存済みの版を確認
                      </Button>
                    </div>
                  ) : (
                    <div
                      role="region"
                      aria-label="下書きの削除確認"
                      aria-busy={deletion === 'pending'}
                    >
                      <h3>この下書きを削除しますか？</h3>
                      <p className="editor-delete-target">
                        <strong>{draft.title || '無題の下書き'}</strong>
                        <span>保存版 {draft.version}</span>
                      </p>
                      <p>
                        保存版と、この画面の未保存の変更は失われます。元に戻せません。公開済みの記事は残ります。
                      </p>
                      <div className="editor-delete-actions">
                        <Button ref={deleteCancel} disabled={busy} onClick={cancelDelete}>
                          キャンセル
                        </Button>
                        <Button
                          className="editor-delete"
                          disabled={busy}
                          onClick={() => void remove()}
                        >
                          {deletion === 'pending'
                            ? '削除結果を確認中…'
                            : '保存版と手元の変更を削除'}
                        </Button>
                      </div>
                    </div>
                  )}
                </section>
              )}
            </>
          ) : ordinary ? (
            chatOpen && (
              <section className="chat-article-empty" aria-label="記事">
                <Icon name="doc" size={28} />
                <p>話した内容から、ここに記事ができていきます。</p>
                {writable && (
                  <Button
                    className="editor-link-button"
                    disabled={busy || publicationBusy}
                    onClick={() =>
                      void ensureChatDraft().then(() =>
                        requestAnimationFrame(() => titleRef.current?.focus()),
                      )
                    }
                  >
                    自分で書き始める
                  </Button>
                )}
              </section>
            )
          ) : (
            <section className="editor-welcome">
              <span aria-hidden="true">✎</span>
              {writable ? (
                <>
                  <h3>小さな経験も、次の誰かのヒントに。</h3>
                  <p>
                    新しい下書きを作成するか、保存した下書きを選んでください。
                    <br />
                    書くことと、読みやすさの確認を行き来できます。
                  </p>
                  <Button
                    className="editor-primary"
                    disabled={busy || publicationBusy || deletionOpen}
                    onClick={() => void create()}
                  >
                    新しい下書きを作成
                  </Button>
                </>
              ) : (
                <p>保存した下書きを選ぶと、読み返したり削除したりできます。</p>
              )}
            </section>
          )}
        </EditorRegion>
      </div>
      {!ordinary && (
        <footer className="editor-footer">
          ローカル専用 · 実際のログイン、本番公開、学生による価値検証は未実施です。
        </footer>
      )}
    </div>
  );
}

/** Suggestions an agent left through MCP, in the paste-flow shape. Used only when pressed. */
function mcpSuggestion(
  hints: { draftId: string; summary: string; tags: string[] }[] | undefined,
  draftId: string,
): AgentArticleMetadata | null {
  const hint = hints?.find((h) => h.draftId === draftId);
  return hint
    ? {
        summary: hint.summary,
        tags: hint.tags,
        audience: '',
        prerequisite: '',
        outcome: '',
        minutes: null,
      }
    : null;
}

/**
 * 書くセッション（DECISIONS 2026-12-17）と URL を合わせる。
 * - /drafts?start=chat（ヘッダーの「AI と話して書く」）：直前のセッションへ。無ければ新しく書く。
 * - /drafts?chat=<下書きID>：そのセッション。/drafts?chat=new：新しく書く（まだ下書きは無い）。
 * - 画面で開いたセッションは、URL を置き換えて同じ形にする（読み直し・別の端末でも同じ所へ戻れる）。
 * 履歴は積まない（戻るボタンは書く画面の前のページへ戻る）。
 */
function ChatRoute({
  chatOpen,
  draftId,
  latest,
  onOpen,
  onNew,
}: {
  chatOpen: boolean;
  draftId: string | null;
  latest: () => Promise<string | null>;
  onOpen: (id: string) => Promise<void>;
  onNew: () => void | Promise<void>;
}) {
  const [params, setParams] = useSearchParams();
  const start = params.get('start') === 'chat';
  const raw = params.get('chat');
  const wanted = raw === 'new' ? 'new' : raw && isChatId(raw) ? raw : null;
  /** 画面と URL が最後に合っていた値（ここが書いた値は、もう一度開かない）。 */
  const settled = useRef<string | null | undefined>(undefined);
  const routing = useRef(false);
  const [routed, setRouted] = useState(0);
  // The handlers are recreated on every render; the route reacts to the URL only.
  const handlers = useRef({ latest, onOpen, onNew });
  handlers.current = { latest, onOpen, onNew };
  useEffect(() => {
    if (start) {
      if (routing.current) return;
      routing.current = true;
      void handlers.current.latest().then((id) => {
        routing.current = false;
        setParams(
          (now) => {
            const next = new URLSearchParams(now);
            next.delete('start');
            next.set('chat', id ?? 'new');
            return next;
          },
          { replace: true },
        );
      });
      return;
    }
    if (!wanted || wanted === settled.current) return;
    settled.current = wanted;
    routing.current = true;
    void Promise.resolve(
      wanted === 'new' ? handlers.current.onNew() : handlers.current.onOpen(wanted),
    ).finally(() => {
      routing.current = false;
      setRouted((n) => n + 1);
    });
  }, [start, wanted, setParams]);
  const shown = chatOpen ? (draftId ?? 'new') : null;
  useEffect(() => {
    if (routing.current || start) return;
    settled.current = shown;
    if (shown === wanted) return;
    setParams(
      (now) => {
        const next = new URLSearchParams(now);
        if (shown) next.set('chat', shown);
        else next.delete('chat');
        return next;
      },
      { replace: true },
    );
  }, [shown, wanted, start, routed, setParams]);
  return null;
}
