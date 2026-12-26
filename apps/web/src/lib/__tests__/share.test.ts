import { describe, it, expect, vi } from 'vitest';
import { shareUrl, type ShareEnv } from '../share';

const data = { title: '予約スケジュール', url: 'https://example.com/book-mirror/abc' };

function env(overrides: Partial<ShareEnv> = {}): ShareEnv {
  return {
    isTouchDevice: true,
    share: vi.fn().mockResolvedValue(undefined),
    writeText: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('shareUrl', () => {
  it('should open the share sheet on touch devices', async () => {
    const e = env();
    await expect(shareUrl(data, e)).resolves.toBe('shared');
    expect(e.share).toHaveBeenCalledWith(data);
    expect(e.writeText).not.toHaveBeenCalled();
  });

  it('should copy only the URL on non-touch devices even if share exists', async () => {
    const e = env({ isTouchDevice: false });
    await expect(shareUrl(data, e)).resolves.toBe('copied');
    expect(e.share).not.toHaveBeenCalled();
    expect(e.writeText).toHaveBeenCalledWith(data.url);
  });

  it('should copy when the share API is unavailable', async () => {
    const e = env({ share: undefined });
    await expect(shareUrl(data, e)).resolves.toBe('copied');
  });

  it('should do nothing when the user closes the share sheet', async () => {
    const abort = Object.assign(new Error('cancel'), { name: 'AbortError' });
    const e = env({ share: vi.fn().mockRejectedValue(abort) });
    await expect(shareUrl(data, e)).resolves.toBe('cancelled');
    expect(e.writeText).not.toHaveBeenCalled();
  });

  it('should not copy when a share sheet is already open', async () => {
    const busy = Object.assign(new Error('busy'), { name: 'InvalidStateError' });
    const e = env({ share: vi.fn().mockRejectedValue(busy) });
    await expect(shareUrl(data, e)).resolves.toBe('cancelled');
    expect(e.writeText).not.toHaveBeenCalled();
  });

  it('should fall back to copying when sharing fails', async () => {
    const e = env({ share: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    await expect(shareUrl(data, e)).resolves.toBe('copied');
  });

  it('should report failure when copying is rejected', async () => {
    const e = env({ isTouchDevice: false, writeText: vi.fn().mockRejectedValue(new Error('no')) });
    await expect(shareUrl(data, e)).resolves.toBe('failed');
  });

  it('should report failure when the clipboard API is unavailable', async () => {
    const e = env({ isTouchDevice: false, writeText: undefined });
    await expect(shareUrl(data, e)).resolves.toBe('failed');
  });
});
