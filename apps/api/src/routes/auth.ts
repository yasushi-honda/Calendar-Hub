import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type { AppEnv } from '../types.js';
import { requireAuth } from '../middleware/auth.js';
import { generateAuthUrl, exchangeCode, getGoogleUserInfo } from '../lib/google-oauth.js';
import {
  saveConnectedAccount,
  listConnectedAccounts,
  deleteConnectedAccount,
} from '../lib/token-store.js';
import { getDb } from '../lib/firebase-admin.js';

export const authRoutes = new Hono<AppEnv>();

// connect/google で発行する形式 (32 バイトの hex)
const STATE_PATTERN = /^[0-9a-f]{64}$/;

// ユーザー初回ログイン時にFirestoreにユーザードキュメント作成
authRoutes.post('/init', requireAuth, async (c) => {
  const user = c.get('user');
  const db = getDb();
  const userRef = db.collection('users').doc(user.uid);
  const doc = await userRef.get();

  if (!doc.exists) {
    await userRef.set({
      email: user.email,
      displayName: '',
      primaryGoogleAccountId: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }

  return c.json({ uid: user.uid, email: user.email });
});

// Google追加アカウント連携: OAuth URLを生成
authRoutes.get('/connect/google', requireAuth, async (c) => {
  const user = c.get('user');

  const state = randomBytes(32).toString('hex');
  const db = getDb();
  await db
    .collection('oauthStates')
    .doc(state)
    .set({
      userId: user.uid,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      createdAt: FieldValue.serverTimestamp(),
    });

  const url = generateAuthUrl(state);
  return c.json({ url });
});

// Google OAuth callback
// ここでは保存しない。state を発行したユーザーと、今このブラウザでログインしているユーザーが
// 同じとは限らない (他人が発行した URL で同意させられる) ため、保存は complete で行う。
authRoutes.get('/callback/google', async (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const error = c.req.query('error');

  if (error) {
    console.warn('OAuth callback returned error:', JSON.stringify(error.slice(0, 100)));
    return c.redirect(`${getFrontendUrl()}/settings?error=${encodeURIComponent(error)}`);
  }

  if (!code || !state) {
    console.warn('OAuth callback rejected: missing params');
    return c.redirect(`${getFrontendUrl()}/settings?error=missing_params`);
  }

  if (
    !STATE_PATTERN.test(state) ||
    !(await getDb().collection('oauthStates').doc(state).get()).exists
  ) {
    console.warn('OAuth callback rejected: unknown state');
    return c.redirect(`${getFrontendUrl()}/settings?error=invalid_state`);
  }

  // fragment はサーバーへ送られないので、遷移先のログに code が残らない
  const fragment = new URLSearchParams({ google_code: code, state });
  return c.redirect(`${getFrontendUrl()}/settings#${fragment}`);
});

// Google OAuth の完了: 連携を始めた本人がログインしている場合だけ保存する
authRoutes.post('/connect/google/complete', requireAuth, async (c) => {
  const user = c.get('user');
  // 本文が JSON でない場合と null の場合も、下の入力チェックで 400 にする
  const body: { code?: unknown; state?: unknown } | null = await c.req.json().catch(() => null);
  const { code, state } = body ?? {};

  if (
    typeof code !== 'string' ||
    !code ||
    typeof state !== 'string' ||
    !STATE_PATTERN.test(state)
  ) {
    return c.json({ error: 'code and state are required' }, 400);
  }

  const rejected = await consumeOAuthState(state, user.uid);
  if (rejected) {
    console.warn(`OAuth complete rejected: ${rejected} uid=${user.uid}`);
    return c.json({ error: 'Invalid or expired state' }, 403);
  }

  try {
    const tokens = await exchangeCode(code);

    if (!tokens.refresh_token) {
      console.warn(`OAuth complete failed: no refresh token uid=${user.uid}`);
      return c.json({ error: 'no_refresh_token' }, 400);
    }

    const userInfo = await getGoogleUserInfo(tokens.access_token!);

    await saveConnectedAccount(
      user.uid,
      'google',
      userInfo.email,
      tokens.refresh_token,
      tokens.scope?.split(' ') ?? [],
    );

    // メインアカウントが未設定なら設定
    const db = getDb();
    const userDoc = await db.collection('users').doc(user.uid).get();
    if (userDoc.exists && !userDoc.data()?.primaryGoogleAccountId) {
      await db
        .collection('users')
        .doc(user.uid)
        .update({
          primaryGoogleAccountId: `google_${userInfo.email.replace(/[^a-zA-Z0-9]/g, '_')}`,
          updatedAt: FieldValue.serverTimestamp(),
        });
    }

    return c.json({ email: userInfo.email });
  } catch (err) {
    // 例外オブジェクト全体は出さない (リクエスト本文に code や client secret を含むことがある)
    console.error('OAuth complete error:', err instanceof Error ? err.message : 'unknown');
    return c.json({ error: 'token_exchange_failed' }, 502);
  }
});

/** state を1回だけ使う。使えない場合は理由を返す (見つかった state はいずれの場合も削除する) */
async function consumeOAuthState(state: string, uid: string): Promise<string | null> {
  const db = getDb();
  const ref = db.collection('oauthStates').doc(state);
  return db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists) return 'unknown state';
    tx.delete(ref);
    const data = doc.data()!;
    if (data.userId !== uid) return 'user mismatch';
    const expiresAt = data.expiresAt?.toDate?.() ?? new Date(data.expiresAt);
    return expiresAt >= new Date() ? null : 'expired state';
  });
}

// 連携アカウント一覧
authRoutes.get('/accounts', requireAuth, async (c) => {
  const user = c.get('user');
  const accounts = await listConnectedAccounts(user.uid);
  return c.json({ accounts });
});

// TimeTreeアカウント連携: email/passwordでログイン、またはセッション直接登録
authRoutes.post('/connect/timetree', requireAuth, async (c) => {
  const user = c.get('user');
  const body = await c.req.json();

  // セッション直接登録モード（ブラウザから取得したsession）
  if (body.sessionId && body.csrfToken && body.email) {
    try {
      await saveConnectedAccount(
        user.uid,
        'timetree',
        body.email,
        JSON.stringify({ sessionId: body.sessionId, csrfToken: body.csrfToken }),
        ['calendar.read', 'calendar.write'],
      );
      return c.json({ success: true, email: body.email });
    } catch (err) {
      console.error('TimeTree session save error:', err);
      return c.json({ error: 'Failed to save TimeTree session' }, 500);
    }
  }

  // email/passwordログインモード
  const { email, password } = body;
  if (!email || !password) {
    return c.json({ error: 'email and password (or sessionId+csrfToken) are required' }, 400);
  }

  try {
    const { TimeTreeAdapter } = await import('@calendar-hub/calendar-sdk');
    const session = await TimeTreeAdapter.login(email, password);

    await saveConnectedAccount(
      user.uid,
      'timetree',
      email,
      JSON.stringify({ sessionId: session.sessionId, csrfToken: session.csrfToken }),
      ['calendar.read', 'calendar.write'],
    );

    return c.json({ success: true, email });
  } catch (err) {
    console.error('TimeTree login error:', err);
    return c.json({ error: 'TimeTree login failed' }, 401);
  }
});

// アカウント連携解除
authRoutes.delete('/accounts/:accountId', requireAuth, async (c) => {
  const user = c.get('user');
  const accountId = c.req.param('accountId');
  await deleteConnectedAccount(user.uid, accountId);
  return c.json({ success: true });
});

function getFrontendUrl(): string {
  return process.env.FRONTEND_URL ?? 'http://localhost:3000';
}
