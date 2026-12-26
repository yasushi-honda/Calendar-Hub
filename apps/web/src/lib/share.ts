export interface ShareEnv {
  /** デスクトップにも navigator.share はあるため、共有メニューはタッチ端末に限る */
  isTouchDevice: boolean;
  share?: (data: { title: string; url: string }) => Promise<void>;
  writeText?: (text: string) => Promise<void>;
}

export type ShareResult = 'shared' | 'cancelled' | 'copied' | 'failed';

export async function shareUrl(
  data: { title: string; url: string },
  env: ShareEnv,
): Promise<ShareResult> {
  if (env.isTouchDevice && env.share) {
    try {
      await env.share(data);
      return 'shared';
    } catch (err) {
      // 閉じた(AbortError)か、二度押しで既に開いている(InvalidStateError)なら何もしない。
      // それ以外の失敗はコピーに切り替える
      if (err instanceof Error && ['AbortError', 'InvalidStateError'].includes(err.name)) {
        return 'cancelled';
      }
    }
  }
  if (!env.writeText) return 'failed';
  try {
    await env.writeText(data.url);
    return 'copied';
  } catch {
    return 'failed';
  }
}
