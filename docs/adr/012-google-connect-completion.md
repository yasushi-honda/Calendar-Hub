# ADR-012: Google アカウント追加連携は、ログイン中の本人の画面から完了させる

- Status: Accepted
- Date: 2026-12-30
- PR: #240

## Context

OAuth のコールバックは認証を持たないため、`state` を発行したユーザーと、同意したブラウザの利用者が同じかを確認できなかった。

## Decision

- `GET /callback/google` は何も保存せず、`code` と `state` を fragment で設定画面へ渡す
- `POST /connect/google/complete` (認証必須) が、`state` を発行した uid と一致する場合だけ token 交換と保存を行う。`state` は1回限り

## 採らなかった案

- cookie による紐づけ: web と API が別オリジンの `run.app` で、third-party cookie になる
- PKCE の追加: ブラウザ単位まで確認できるが、主な経路は uid の照合で塞がるため、仕組みを増やさない

## Consequences

- ログインが切れた状態で戻ると、連携の操作をやり直す
- API が web より先にデプロイされるため、この方式を変えるときは切替の数分間に連携が失敗しうる
- Cloud Run の基盤リクエストログは、アプリ側のログ加工の対象外
