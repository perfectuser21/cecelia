import { parseAndCreate, parseIntent } from '../intent.js';
import { internalAuthOrLoopback } from '../middleware/internal-auth.js';

export async function createFromAuthorizedIntent(req, res, input, options, parsed) {
  parsed ??= await parseIntent(input, options);
  if (parsed.codingRequest?.write && options?.createTasks !== false) {
    const preview = await parseAndCreate(input, { ...options, createTasks: false }, parsed);
    if (preview.codingIntake.status !== 'ready') return preview;

    // This middleware either admits the request synchronously or sends its own error response.
    let authorized = false;
    internalAuthOrLoopback(req, res, () => { authorized = true; });
    if (!authorized) return null;
  }
  return parseAndCreate(input, options, parsed);
}
