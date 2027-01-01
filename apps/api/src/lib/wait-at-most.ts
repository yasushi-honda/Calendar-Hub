/** work を中断せず、待つ時間だけを区切る。work は reject しない Promise を渡すこと */
export async function waitAtMost(work: Promise<void>, ms: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`Still pending: ${label}`);
      // 完了ログがなければ、処理が打ち切られたと分かる
      void work.then(() => console.log(`Work finished after the wait limit: ${label}`));
      resolve();
    }, ms);
  });
  await Promise.race([work, limit]);
  clearTimeout(timer);
}
