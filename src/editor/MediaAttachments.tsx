import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Button } from '@base-ui/react/button';
import { createMediaClient, MediaLimitError, prepareImage } from './media-client';
import PrivateImage from './PrivateImage';
import {
  MEDIA_LIMIT_MESSAGE,
  MEDIA_PER_DRAFT,
  publicMediaPath,
  type MediaReceipt,
} from '../shared/media';
import type { PhotoMarker } from './photo-marker';
import './media.css';
/** Lets the body field save a pasted or dropped image through this panel's upload (#351). */
export interface MediaAttachmentsHandle {
  /** Why `count` more images cannot be added now, or null. Checked before anything is sent. */
  refusal(count: number): string | null;
  /** Saves one image like 「画像を選ぶ」; resolves with its public path or the reason it was not added. */
  attach(file: File): Promise<{ path: string } | { reason: string }>;
}
interface Props {
  kind: 'articles' | 'projects';
  draft: { id: string; version: number };
  csrfToken: string;
  fetcher: typeof fetch;
  disabled: boolean;
  onInsert: (text: string) => void;
  /** 「（写真：…）」 markers in the body (#303). With them, the student picks where the image goes. */
  markers?: PhotoMarker[];
  onPlace?: (marker: PhotoMarker, path: string) => void;
  onBusy?: (busy: boolean) => void;
  onUncertain?: (uncertain: boolean) => void;
}
export default forwardRef<MediaAttachmentsHandle, Props>(function MediaAttachments(
  {
    kind,
    draft,
    csrfToken,
    fetcher,
    disabled,
    onInsert,
    markers = [],
    onPlace,
    onBusy,
    onUncertain,
  }: Props,
  ref,
) {
  const client = useMemo(() => createMediaClient(csrfToken, fetcher), [csrfToken, fetcher]);
  const [images, setImages] = useState<MediaReceipt[]>([]),
    [message, setMessage] = useState(''),
    [loaded, setLoaded] = useState(false),
    [listFailed, setListFailed] = useState(false),
    [busy, setBusy] = useState(false),
    [pending, setPending] = useState<{ id: string; blob: Blob; version: number } | null>(null);
  const current = useRef(true),
    locked = useRef(false),
    file = useRef<HTMLInputElement>(null),
    controller = useRef<AbortController | null>(null);
  // null follows the first remaining marker, so after one is filled the next is chosen.
  const [target, setTarget] = useState<string | null>(null);
  const placeable = onPlace ? markers : [];
  const chosen =
    target === 'end' ? undefined : (placeable.find((m) => m.key === target) ?? placeable[0]);
  function insert(id: string) {
    if (chosen && onPlace) {
      onPlace(chosen, publicMediaPath(id));
      return `「${chosen.kind}：${chosen.label}」の位置に入れました。`;
    }
    onInsert(`\n\n![画像](${publicMediaPath(id)})\n`);
    return '本文に入れました。';
  }
  useEffect(() => {
    current.current = true;
    setImages([]);
    setPending(null);
    setLoaded(false);
    setListFailed(false);
    setMessage('');
    // The panel reads its own list; a retry is offered only when that read fails.
    void client.list(kind, draft.id).then(
      (v) => {
        if (current.current) {
          setImages(v);
          setLoaded(true);
        }
      },
      () => {
        if (current.current) {
          setListFailed(true);
          setLoaded(true);
          setMessage('保存した画像を読み込めませんでした。');
        }
      },
    );
    return () => {
      current.current = false;
      // Bounded reads/writes finish their EOF session proof and discard late results.
      // Scope invalidation remains owned by the shared session guard.
      onBusy?.(false);
    };
  }, [client, kind, draft.id, onBusy]);
  useEffect(() => {
    onUncertain?.(Boolean(pending));
    return () => onUncertain?.(false);
  }, [pending, onUncertain]);
  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (locked.current || disabled) return;
    locked.current = true;
    setBusy(true);
    onBusy?.(true);
    controller.current = new AbortController();
    try {
      await action(controller.current.signal);
    } finally {
      locked.current = false;
      controller.current = null;
      if (current.current) {
        setBusy(false);
        onBusy?.(false);
      }
    }
  }
  async function reload(signal: AbortSignal, done: string) {
    try {
      const v = await client.list(kind, draft.id, signal);
      if (current.current) {
        setImages(v);
        setListFailed(false);
        setMessage(done);
      }
    } catch {
      if (current.current) {
        setListFailed(true);
        setMessage('保存した画像を読み込めませんでした。');
      }
    }
  }
  /** With `placed`, the caller writes the line itself (a paste/drop at the cursor). */
  async function send(
    command: { id: string; blob: Blob; version: number },
    signal: AbortSignal,
    placed = false,
  ): Promise<{ id: string } | { reason: string }> {
    setPending(command);
    try {
      const r = await client.upload(
        kind,
        draft.id,
        command.version,
        command.id,
        command.blob,
        signal,
      );
      if (!current.current) return { id: r.id };
      setPending(null);
      setImages((old) => [...old.filter((i) => i.id !== r.id), r]);
      setMessage(
        `画像を保存して${placed ? '本文に入れました。' : insert(r.id)}位置情報などは消してあります。`,
      );
      return { id: r.id };
    } catch (error) {
      if (error instanceof MediaLimitError) {
        // A definitive refusal: nothing was saved, so there is nothing to confirm or resend.
        if (current.current) {
          setPending(null);
          setMessage(error.message);
        }
        return { reason: error.message };
      }
      const reason = '画像を保存できたか分かりませんでした。';
      if (current.current) setMessage(reason);
      return { reason };
    }
  }
  function refusal(count: number): string | null {
    if (disabled || !loaded || locked.current)
      return '今は画像を追加できません。少し待ってください。';
    if (listFailed) return '保存した画像を読み込めませんでした。';
    if (pending) return '結果未確定の画像があります。下の「画像」で確かめてください。';
    if (images.length + count > MEDIA_PER_DRAFT) return MEDIA_LIMIT_MESSAGE.draft;
    return null;
  }
  // Recreated every render so the body field always reads the current state.
  useImperativeHandle(ref, () => ({
    refusal,
    async attach(selected) {
      const refused = refusal(1);
      if (refused) return { reason: refused };
      let result: { path: string } | { reason: string } = {
        reason: '画像の準備ができませんでした。',
      };
      await run(async (signal) => {
        try {
          setMessage('画像を縮小・最適化しています…');
          const blob = await prepareImage(selected);
          if (!current.current || signal.aborted) return;
          const r = await send(
            { id: crypto.randomUUID(), blob, version: draft.version },
            signal,
            true,
          );
          result = 'id' in r ? { path: publicMediaPath(r.id) } : r;
        } catch (error) {
          const reason = error instanceof Error ? error.message : '画像の準備ができませんでした。';
          if (current.current) setMessage(reason);
          result = { reason };
        }
      });
      return result;
    },
  }));
  async function select(selected: File) {
    await run(async (signal) => {
      try {
        setMessage('画像を縮小・最適化しています…');
        const blob = await prepareImage(selected);
        if (!current.current || signal.aborted) return;
        await send({ id: crypto.randomUUID(), blob, version: draft.version }, signal);
      } catch (error) {
        if (current.current)
          setMessage(error instanceof Error ? error.message : '画像の準備ができませんでした。');
      }
    });
    if (file.current) file.current.value = '';
  }
  return (
    <section className="media-attachments" aria-label="下書きの画像" aria-busy={!loaded}>
      <div className="media-head">
        <h3>画像</h3>
        <span className="media-private">
          <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12">
            <path
              d="M4.5 7V5a3.5 3.5 0 0 1 7 0v2M3.5 7h9v7h-9z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            />
          </svg>
          公開するまで本人だけ
        </span>
        <label
          className={
            'media-pick' +
            (disabled || !loaded || busy || Boolean(pending) || images.length >= MEDIA_PER_DRAFT
              ? ' is-disabled'
              : '')
          }
        >
          <span aria-hidden="true">＋ 画像を選ぶ</span>
          <input
            className="media-file"
            ref={file}
            type="file"
            accept="image/jpeg,image/png"
            aria-label="下書きへ画像を追加"
            disabled={
              disabled || !loaded || busy || Boolean(pending) || images.length >= MEDIA_PER_DRAFT
            }
            onChange={(e) => {
              const selected = e.target.files?.[0];
              if (selected) void select(selected);
            }}
          />
        </label>
      </div>
      {placeable.length > 0 && (
        <div className="media-target">
          <label htmlFor={'media-target-' + draft.id}>入れる場所</label>
          <select
            id={'media-target-' + draft.id}
            value={chosen ? chosen.key : 'end'}
            disabled={disabled || busy}
            onChange={(e) => setTarget(e.target.value)}
          >
            {placeable.map((m) => (
              <option key={m.key} value={m.key}>
                {m.kind}：{m.label}
                {m.ordinal > 1 ? `（${m.ordinal}つ目）` : ''}
              </option>
            ))}
            <option value="end">本文の最後</option>
          </select>
          <p className="media-note">
            本文に写真・図の印が{placeable.length}
            か所あります。選んだ印を画像に置き換え、印の言葉を画像の説明にします。
          </p>
        </div>
      )}
      <p aria-live="polite">{message}</p>
      {loaded && !listFailed && images.length >= MEDIA_PER_DRAFT && (
        <p className="media-note">画像は1つの下書きに{MEDIA_PER_DRAFT}枚までです。</p>
      )}
      {pending && (
        <div>
          <p>結果未確定の画像があります。別の画像を送る前に確認してください。</p>
          <Button
            disabled={disabled || busy || pending.version !== draft.version}
            onClick={() =>
              void run(async (signal) => {
                await send(pending, signal);
              })
            }
          >
            同じ画像の保存を確認・再送
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              setPending(null);
              // Re-read what the server actually kept instead of asking the student to do it.
              if (disabled) {
                setListFailed(true);
                setMessage('再送は取り下げました。');
              } else void run((signal) => reload(signal, '再送は取り下げました。'));
            }}
          >
            手元の再送を取り下げる
          </Button>
        </div>
      )}
      {listFailed && (
        <Button
          disabled={disabled || busy}
          onClick={() => void run((signal) => reload(signal, ''))}
        >
          もう一度
        </Button>
      )}
      <div className="media-grid">
        {images.map((image) => (
          <figure key={image.id}>
            <PrivateImage id={image.id} alt="下書きの画像" fetcher={fetcher} scopeKey={csrfToken} />
            <figcaption>
              {image.width} × {image.height} · {Math.ceil(image.bytes / 1024)} KiB
            </figcaption>
            <Button
              disabled={disabled || busy || Boolean(pending)}
              onClick={() => setMessage(insert(image.id))}
            >
              本文へ参照を入れる
            </Button>
            <Button
              disabled={disabled || busy}
              onClick={() => {
                if (
                  !window.confirm(
                    '未公開で、保存した本文から参照を外した画像だけ削除できます。削除しますか？',
                  )
                )
                  return;
                void run(async (signal) => {
                  try {
                    await client.remove(image.id, signal);
                    if (current.current) {
                      setImages((old) => old.filter((i) => i.id !== image.id));
                      setMessage('画像を削除しました。');
                    }
                  } catch {
                    if (current.current)
                      setMessage(
                        '削除を確認できません。本文から参照を外して保存したか、公開版に含まれていないか確認してください。',
                      );
                  }
                });
              }}
            >
              画像を削除
            </Button>
          </figure>
        ))}
      </div>
    </section>
  );
});
