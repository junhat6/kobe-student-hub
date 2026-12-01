import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@base-ui/react/button';
import { createRegistrationClient, RegistrationClientError } from './registration-client';
import { canonicalEnrollmentYears } from '../shared/enrollment';
import EnrollmentYearsPicker from '../shared/EnrollmentYearsPicker';
import Icon from '../shared/Icon';
import './account.css';
import SignupPreview from './SignupPreview';

type Phase = 'checking' | 'ready' | 'starting' | 'unknown' | 'leaving';
type Operation = { controller: AbortController; generation: number };
export default function Registration({ mode }: { mode: 'signup' | 'login' }) {
  const signup = mode === 'signup',
    navigate = useNavigate(),
    id = useId();
  const client = useMemo(() => createRegistrationClient({ origin: location.origin }), []);
  const mounted = useRef(false),
    generation = useRef(0),
    operation = useRef<Operation | null>(null);
  const departing = useRef(false);
  const [admission, setAdmission] = useState(''),
    [graduation, setGraduation] = useState('');
  const [phase, setPhase] = useState<Phase>('checking'),
    [mayRestart, setMayRestart] = useState(false);
  const [message, setMessage] = useState('現在のログイン状態を確認しています…');
  // 主ボタンは年度の前から押せる。押して空欄があれば、ここに理由を出し空欄へ移る（#321）。
  const [yearsMissing, setYearsMissing] = useState(false);
  const years =
    admission && graduation
      ? canonicalEnrollmentYears({
          admissionYear: Number(admission),
          graduationYear: Number(graduation),
        })
      : null;
  const busy = phase === 'checking' || phase === 'starting' || phase === 'leaving';
  const current = (op: Operation) =>
    mounted.current &&
    operation.current === op &&
    generation.current === op.generation &&
    !op.controller.signal.aborted &&
    document.visibilityState === 'visible';
  function begin(next: Phase) {
    if (operation.current) return null;
    departing.current = false;
    const op = { controller: new AbortController(), generation: ++generation.current };
    operation.current = op;
    setPhase(next);
    return op;
  }
  function finish(op: Operation) {
    if (operation.current === op) operation.current = null;
  }
  function cancel() {
    const pending = operation.current;
    if (!pending) return;
    operation.current = null;
    generation.current++;
    pending.controller.abort();
    setPhase('unknown');
    setMayRestart(false);
    setMessage(
      '通信を中止しました。認証の状態はまだ確認できません。入力を残しています。登録状態を確認してから続けてください。',
    );
  }
  async function inspect(initial = false) {
    const op = begin('checking');
    if (!op) return;
    setMayRestart(false);
    setMessage('現在のログイン状態と年度の保存状態を確認しています…');
    try {
      await client.inspect(op.controller.signal);
      if (!current(op)) return;
      setPhase('leaving');
      navigate('/account', { replace: true });
    } catch (error) {
      if (!current(op)) return;
      if (error instanceof RegistrationClientError && error.kind === 'signed-out') {
        setPhase(initial ? 'ready' : 'unknown');
        setMayRestart(!initial);
        setMessage(
          initial
            ? ''
            : '現在のログインは確認できませんでした。認証をやり直す場合は、入力を確認して新しく開始できます。',
        );
      } else {
        setPhase('unknown');
        setMessage(
          '登録・ログインの状態を確認できませんでした。入力を残しています。もう一度、登録状態を確認してください。',
        );
      }
    } finally {
      finish(op);
    }
  }
  async function start() {
    if (phase !== 'ready') return;
    if (signup && !years) {
      setYearsMissing(true);
      document.getElementById(id + (admission ? 'graduation' : 'admission'))?.focus();
      return;
    }
    const op = begin('starting');
    if (!op) return;
    setMayRestart(false);
    setMessage('学校Googleの画面を準備しています…');
    try {
      const result = signup
        ? await client.startRegistration(years!, op.controller.signal)
        : await client.startLogin(op.controller.signal);
      if (!current(op)) return;
      departing.current = true;
      setPhase('leaving');
      setMessage('学校Googleの画面へ移動します…');
      window.location.assign(result.authorizationUrl);
    } catch {
      if (!current(op)) return;
      setPhase('unknown');
      setMessage(
        'Google認証を開始できたか確認できませんでした。入力を残しています。再送せず、登録状態を確認してください。',
      );
    } finally {
      finish(op);
    }
  }
  useEffect(() => {
    mounted.current = true;
    void inspect(true);
    const returned = () => {
      if (!departing.current) return;
      departing.current = false;
      setPhase('unknown');
      setMayRestart(false);
      setMessage('画面に戻りました。登録・ログインの状態を確認してから続けてください。');
    };
    const suspend = () => {
      cancel();
      if (departing.current) {
        setPhase('unknown');
        setMayRestart(false);
      }
    };
    const visibility = () => {
      if (document.visibilityState !== 'visible') suspend();
      else returned();
    };
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', returned);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      mounted.current = false;
      generation.current++;
      operation.current?.controller.abort();
      operation.current = null;
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', returned);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [client]);
  return (
    <section className="account-entry" aria-labelledby={id + 'heading'}>
      <h1 id={id + 'heading'}>{signup ? '学生として登録する' : 'ログインする'}</h1>
      {/* 進行中の文言はボタンの表示と重なるので読み上げだけにし、失敗・やり直しの案内だけを見せる（原則6）。 */}
      <p
        className={
          phase === 'checking' || phase === 'starting' || phase === 'leaving'
            ? 'account-message sr-only'
            : 'account-message'
        }
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        {message}
      </p>
      <form
        autoComplete="off"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        {signup && (
          <fieldset disabled={busy || phase === 'unknown'}>
            <legend className="account-legend">在学期間</legend>
            <EnrollmentYearsPicker
              id={id}
              admission={admission}
              graduation={graduation}
              onChange={(next) => {
                setAdmission(next.admission);
                setGraduation(next.graduation);
              }}
            />
            {yearsMissing && !years && (
              <p className="account-error" id={id + 'years-missing'} role="alert">
                入学と卒業予定を選んでから登録してください。
              </p>
            )}
          </fieldset>
        )}
        <Button
          className="primary account-google"
          type="submit"
          disabled={phase !== 'ready'}
          aria-describedby={yearsMissing && !years ? id + 'years-missing' : undefined}
        >
          {phase === 'leaving'
            ? '移動しています…'
            : phase === 'starting'
              ? 'Googleの画面を準備しています…'
              : signup
                ? '学校Googleで登録'
                : '学校Googleでログイン'}
        </Button>
      </form>
      <p className="account-privacy">
        <Link
          to="/guide"
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
          aria-label="利用ルールと情報の扱い（別のタブ）"
          title="別のタブで開く"
        >
          利用ルールと情報の扱い
          <Icon name="external" size={16} />
        </Link>
      </p>
      {(phase === 'checking' || phase === 'starting') && (
        <Button className="account-secondary" onClick={cancel}>
          通信を中止
        </Button>
      )}
      {phase === 'leaving' && departing.current && (
        <Button
          className="account-secondary"
          onClick={() => {
            window.stop();
            departing.current = false;
            setPhase('unknown');
            setMayRestart(false);
            setMessage('Googleへの移動を中止しました。登録状態を確認してから続けてください。');
          }}
        >
          Googleへの移動を中止
        </Button>
      )}
      {phase === 'unknown' && (
        <div className="account-recovery">
          <Button className="account-secondary" onClick={() => void inspect()}>
            登録状態を確認
          </Button>
          {mayRestart && (
            <Button
              className="account-secondary"
              onClick={() => {
                setPhase('ready');
                setMayRestart(false);
                setMessage('入力を確認してから、Google認証を新しく開始してください。');
              }}
            >
              入力を確認してやり直す
            </Button>
          )}
        </div>
      )}
      <p className="account-switch">
        {signup ? 'すでに登録していますか？' : '初めて利用しますか？'}{' '}
        <Link to={signup ? '/login' : '/signup'}>
          {signup ? 'ログインする' : '学生として登録する'}
        </Link>
      </p>
      {/* DECISIONS 2026-12-01: the invite link lands here, so show what is inside first. */}
      {signup && phase !== 'leaving' && <SignupPreview />}
    </section>
  );
}
