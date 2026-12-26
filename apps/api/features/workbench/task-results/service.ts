export interface TaskRecord {
  id: string; title?: string; status?: string; created_at?: string;
  updated_at?: string; completed_at?: string; [key: string]: unknown;
}
export const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
async function readJson(url: string, signal: AbortSignal, message: string): Promise<unknown> {
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(message);
    return await response.json();
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new Error(message);
  }
}
export async function readTask(id: string, signal: AbortSignal): Promise<TaskRecord> {
  const body = record(await readJson(`/api/brain/tasks/tasks/${encodeURIComponent(id)}`, signal, '任务详情读取失败，请刷新重试。'));
  if (body.id !== id) throw new Error('任务详情读取失败：任务编号不一致。');
  return body as TaskRecord;
}
