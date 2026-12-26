import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import QuickCapture from '@features/core/gtd/components/QuickCapture';
import { newSourceId } from '@features/core/gtd/components/capture-id';

const captureId = 'b73a7e69-5b08-460f-a290-8f8371403ac8';
beforeEach(() => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ id: captureId, status: 'inbox' }, { status: 201 }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('记录真实回执', () => {
  it('HTTP环境没有randomUUID时使用安全随机数生成UUID', () => {
    const random = vi.fn((bytes: Uint8Array) => { bytes.fill(13); return bytes; });
    vi.stubGlobal('crypto', { getRandomValues: random });
    expect(newSourceId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(random).toHaveBeenCalledTimes(1);
  });
  it('无安全随机数时明确阻止提交', () => {
    vi.stubGlobal('crypto', undefined);
    expect(newSourceId).toThrow('无法生成安全');
  });
  it('裸capture回执传给旧兼容回调并限制2000字', async () => {
    const callback = vi.fn(); render(<QuickCapture onSuccess={callback} />);
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('maxLength', '2000');
    fireEvent.change(input, { target: { value: '一个想法' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(callback).toHaveBeenCalledWith(expect.objectContaining({ id: captureId })));
    expect(input).toHaveValue('');
  });
  it('记录网络失败给中文说明并保留输入', async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    render(<QuickCapture />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '断线的草稿' } });
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('记录保存失败');
    expect(screen.getByRole('textbox')).toHaveValue('断线的草稿');
  });
  it('200没有真实captureid也保留文字且不通知成功', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ status: 'ok' }));
    const callback = vi.fn(); render(<QuickCapture onSuccess={callback} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '不要丢掉' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByRole('alert');
    expect(input).toHaveValue('不要丢掉'); expect(callback).not.toHaveBeenCalled();
  });
});
