import { useCallback, useEffect, useRef } from 'react';
import { Link, useBlocker, useSearchParams, type Location } from 'react-router-dom';
import AccountSessionBoundary from './AccountSessionBoundary';
import DraftEditor from '../editor/DraftEditor';
import OwnPublications from '../editor/OwnPublications';
import './account.css';
import './ordinary-drafts.css';
import ProfileFirst from './ProfileFirst';
import { ParticipationNotice, useOwnParticipation, writesClosed } from './participation';

function OwnDrafts({
  csrfToken,
  fetcher,
  rescue,
  onNavigationRiskChange,
  onPublicationRiskChange,
}: {
  csrfToken: string;
  fetcher: typeof fetch;
  rescue: Parameters<typeof DraftEditor>[0]['rescue'];
  onNavigationRiskChange: (value: boolean) => void;
  onPublicationRiskChange: (value: boolean) => void;
}) {
  const participation = useOwnParticipation(csrfToken, fetcher);
  // #270: 公開中 is a tab of this screen (as on Zenn・note), kept in the URL so it can be
  // reloaded, shared with oneself and reached with the back button. Unknown values mean 下書き.
  const published = useSearchParams()[0].get('tab') === 'published';
  return (
    <>
      <ParticipationNotice participation={participation} place="drafts" />
      <ProfileFirst csrfToken={csrfToken} bypass={writesClosed(participation)}>
        <DraftEditor
          variant="ordinary"
          csrfToken={csrfToken}
          fetcher={fetcher}
          rescue={rescue}
          writable={!writesClosed(participation)}
          onNavigationRiskChange={onNavigationRiskChange}
          manageTab={published ? 'published' : 'drafts'}
          publishedPanel={
            published && (
              <OwnPublications
                csrfToken={csrfToken}
                fetcher={fetcher}
                surface="ordinary"
                onNavigationRiskChange={onPublicationRiskChange}
              />
            )
          }
        />
      </ProfileFirst>
    </>
  );
}
/**
 * 書くセッションの印（?chat=・?start=chat、DECISIONS 2026-12-17）だけが変わる移動は、画面を離れないので止めない。
 * 画面は同じ下書きのまま URL を合わせるだけで、別のセッションへ移るときは書く画面が先に保存し、
 * 保存できなければ自分で確かめる（DraftEditor の readyToSwitch）。
 */
function sessionMarkOnly(from: Location, to: Location) {
  if (from.pathname !== to.pathname || from.hash !== to.hash) return false;
  const strip = (search: string) => {
    const params = new URLSearchParams(search);
    params.delete('chat');
    if (params.get('start') === 'chat') params.delete('start');
    return params.toString();
  };
  return strip(from.search) === strip(to.search);
}

/** Route protection belongs to the ordinary data router, outside session visibility changes. */
export default function OrdinaryDrafts() {
  const risk = useRef(false),
    rescueRisk = useRef(false),
    publicationRisk = useRef(false);
  const onNavigationRiskChange = useCallback((value: boolean) => {
    risk.current = value;
  }, []);
  const onPublicationRiskChange = useCallback((value: boolean) => {
    publicationRisk.current = value;
  }, []);
  const onRescueChange = useCallback((value: boolean) => {
    rescueRisk.current = value;
  }, []);
  const blocker = useBlocker(
    useCallback(
      ({ currentLocation, nextLocation }: { currentLocation: Location; nextLocation: Location }) =>
        (risk.current || rescueRisk.current || publicationRisk.current) &&
        !sessionMarkOnly(currentLocation, nextLocation),
      [],
    ),
  );
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (
      window.confirm(
        '未保存の編集、または結果を確認中の操作があります。この画面を離れると手元の編集は失われます。送信済みの保存・作成は取り消せません。送信済みの削除も取り消せません。移動しますか？',
      )
    )
      blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  return (
    <section className="ordinary-drafts">
      <AccountSessionBoundary
        variant="authoring"
        onRescueChange={onRescueChange}
        signedOutContent={
          <div className="account-signed-out">
            <Link className="primary" to="/login">
              ログインする
            </Link>
            <Link to="/signup">初めての方は学生として登録する</Link>
          </div>
        }
      >
        {({ csrfToken, fetcher, rescue }) => (
          <OwnDrafts
            csrfToken={csrfToken}
            fetcher={fetcher}
            rescue={rescue}
            onNavigationRiskChange={onNavigationRiskChange}
            onPublicationRiskChange={onPublicationRiskChange}
          />
        )}
      </AccountSessionBoundary>
    </section>
  );
}
