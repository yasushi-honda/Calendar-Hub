'use client';

import { useState, useEffect, useRef } from 'react';
import { shareUrl } from '../lib/share';

/** 公開予約ページの URL を共有する。path はクエリを含まない公開ページのパス */
export function ShareButton({ path, title }: { path: string; title: string }) {
  const [copied, setCopied] = useState(false);
  const [manualUrl, setManualUrl] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  const handleClick = async () => {
    const url = `${window.location.origin}${path}`;
    const result = await shareUrl(
      { title, url },
      {
        isTouchDevice: window.matchMedia('(pointer: coarse)').matches,
        share: navigator.share?.bind(navigator),
        writeText: navigator.clipboard?.writeText.bind(navigator.clipboard),
      },
    );
    if (result === 'cancelled') return;
    clearTimeout(timer.current);
    setManualUrl(result === 'failed' ? url : null);
    setCopied(result === 'copied');
    if (result === 'copied') timer.current = setTimeout(() => setCopied(false), 2500);
  };

  return (
    <div style={s.wrap}>
      <button type="button" onClick={handleClick} style={s.button} data-testid="share-button">
        <span aria-hidden="true">↗</span>
        <span aria-live="polite">{copied ? 'URLをコピーしました' : 'このページを共有'}</span>
      </button>
      {manualUrl && (
        <label role="alert" style={s.manual}>
          コピーできませんでした。下の URL を選択してコピーしてください
          <input
            readOnly
            value={manualUrl}
            onFocus={(e) => e.currentTarget.select()}
            // Safari はクリックでフォーカス時の全選択が解除されるため、クリックでも選択する
            onClick={(e) => e.currentTarget.select()}
            style={s.input}
          />
        </label>
      )}
    </div>
  );
}

const s: Record<string, React.CSSProperties> = {
  wrap: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '16px' },
  button: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    alignSelf: 'flex-start',
    minHeight: '44px',
    padding: '10px 18px',
    background: 'none',
    border: '1px solid var(--color-accent)',
    borderRadius: '10px',
    color: 'var(--color-accent)',
    fontSize: '13px',
    fontWeight: 500,
    fontFamily: 'inherit',
    cursor: 'pointer',
  },
  manual: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    fontSize: '12px',
    color: 'var(--color-text-muted)',
  },
  input: {
    width: '100%',
    padding: '8px 10px',
    background: 'var(--color-bg)',
    border: '1px solid var(--color-border)',
    borderRadius: '8px',
    color: 'var(--color-text)',
    // 16px 未満だと iOS Safari がフォーカス時に画面を拡大する
    fontSize: '16px',
  },
};
