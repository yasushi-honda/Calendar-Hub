import { describe, it, expect, vi, beforeEach } from 'vitest';

const states = new Map<string, Record<string, unknown>>();
const saveConnectedAccount = vi.fn();
const exchangeCode = vi.fn();
const updateDoc = vi.fn();

vi.mock('../lib/firebase-admin.js', () => {
  const ref = (id: string) => ({
    id,
    // 実際の snapshot と同じく、取得後に削除しても内容は変わらない
    get: async () => {
      const data = states.get(id);
      return { exists: data !== undefined, data: () => data };
    },
    delete: async () => void states.delete(id),
    update: async (data: unknown) => updateDoc(id, data),
  });
  return {
    getDb: () => ({
      collection: () => ({ doc: ref }),
      runTransaction: async (fn: (tx: unknown) => unknown) =>
        fn({
          get: (r: ReturnType<typeof ref>) => r.get(),
          delete: (r: ReturnType<typeof ref>) => void states.delete(r.id),
        }),
    }),
    // Bearer トークンの文字列をそのまま uid にする
    getAdminAuth: () => ({ verifyIdToken: async (token: string) => ({ uid: token }) }),
  };
});
vi.mock('../lib/google-oauth.js', () => ({
  generateAuthUrl: vi.fn(),
  exchangeCode: (code: string) => exchangeCode(code),
  getGoogleUserInfo: async () => ({ email: 'someone@example.com' }),
}));
vi.mock('../lib/token-store.js', () => ({
  saveConnectedAccount: (...args: unknown[]) => saveConnectedAccount(...args),
  listConnectedAccounts: vi.fn(),
  deleteConnectedAccount: vi.fn(),
}));

const { authRoutes } = await import('../routes/auth.js');
const { redactOAuthQuery } = await import('../lib/redact-log.js');

const STATE = 'a'.repeat(64);

const callback = (state = STATE) =>
  authRoutes.request(`/callback/google?code=the-code&state=${state}`);

const complete = (uid: string, body: unknown = { code: 'the-code', state: STATE }) =>
  authRoutes.request('/connect/google/complete', {
    method: 'POST',
    headers: { Authorization: `Bearer ${uid}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-05-01T00:00:00Z'));
  states.clear();
  states.set(STATE, { userId: 'owner', expiresAt: new Date(Date.now() + 60_000) });
  saveConnectedAccount.mockReset();
  updateDoc.mockReset();
  exchangeCode.mockReset().mockResolvedValue({ access_token: 'a', refresh_token: 'r' });
});

describe('GET /callback/google', () => {
  it('何も保存せず、code と state を fragment で設定画面へ渡す', async () => {
    const res = await callback();

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      `http://localhost:3000/settings#google_code=the-code&state=${STATE}`,
    );
    expect(exchangeCode).not.toHaveBeenCalled();
    expect(saveConnectedAccount).not.toHaveBeenCalled();
  });

  it('存在しない state は code を渡さない', async () => {
    const res = await callback('b'.repeat(64));

    expect(res.headers.get('location')).toBe('http://localhost:3000/settings?error=invalid_state');
  });
});

describe('POST /connect/google/complete', () => {
  it('連携を始めた本人なら保存する', async () => {
    const res = await complete('owner');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: 'someone@example.com' });
    expect(saveConnectedAccount).toHaveBeenCalledWith(
      'owner',
      'google',
      'someone@example.com',
      'r',
      [],
    );
  });

  it('メインアカウントが未設定なら、連携したアカウントを設定する', async () => {
    states.set('owner', { primaryGoogleAccountId: null });

    await complete('owner');

    expect(updateDoc).toHaveBeenCalledWith(
      'owner',
      expect.objectContaining({ primaryGoogleAccountId: 'google_someone_example_com' }),
    );
  });

  it('別のユーザーが完了しようとしたら、交換も保存もしない', async () => {
    const res = await complete('other');

    expect(res.status).toBe(403);
    expect(exchangeCode).not.toHaveBeenCalled();
    expect(saveConnectedAccount).not.toHaveBeenCalled();
  });

  it('同じ state は1回しか使えない', async () => {
    await complete('owner');
    const res = await complete('owner');

    expect(res.status).toBe(403);
    expect(saveConnectedAccount).toHaveBeenCalledTimes(1);
  });

  it('期限切れの state は使えない', async () => {
    states.set(STATE, { userId: 'owner', expiresAt: new Date(Date.now() - 1) });

    expect((await complete('owner')).status).toBe(403);
    expect(saveConnectedAccount).not.toHaveBeenCalled();
  });

  it.each([{}, { code: 'c' }, { code: '', state: STATE }, { code: 'c', state: 'a/b' }, null])(
    '不正な入力 %j は 400',
    async (body) => {
      expect((await complete('owner', body)).status).toBe(400);
    },
  );

  it('ログインしていなければ 401', async () => {
    const res = await authRoutes.request('/connect/google/complete', { method: 'POST' });

    expect(res.status).toBe(401);
  });
});

describe('redactOAuthQuery', () => {
  it('callback のクエリをログから落とす', () => {
    expect(redactOAuthQuery('<-- GET /api/auth/callback/google?code=x&state=y')).toBe(
      '<-- GET /api/auth/callback/google',
    );
    expect(redactOAuthQuery('--> GET /api/auth/callback/google?code=x 302 5ms')).toBe(
      '--> GET /api/auth/callback/google 302 5ms',
    );
  });

  it('他のパスは変えない', () => {
    expect(redactOAuthQuery('--> GET /api/calendars/events?timeMin=1 200')).toBe(
      '--> GET /api/calendars/events?timeMin=1 200',
    );
  });
});
