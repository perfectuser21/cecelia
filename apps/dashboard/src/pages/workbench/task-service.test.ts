import { describe, expect, it, vi } from 'vitest';
import { readTask } from '@features/core/workbench/task-results/service';

describe('任务详情', () => {
  it.each(['network', 'non-json'])('读取失败%s统一中文提示', async failure => {
    if (failure === 'network') vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    else vi.mocked(fetch).mockImplementation(async () => new Response('<html>bad gateway</html>'));
    await expect(readTask('a73a7e69-5b08-460f-a290-8f8371403ac8', new AbortController().signal)).rejects.toThrow('任务详情读取失败');
  });
  it('读取主动取消仍保留AbortError', async () => {
    vi.mocked(fetch).mockRejectedValue(new DOMException('取消', 'AbortError'));
    await expect(readTask('a73a7e69-5b08-460f-a290-8f8371403ac8', new AbortController().signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
