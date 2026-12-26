import { createSecretBox, startMcpEventDispatcher } from './lib/mcp-events.js';

let ready = false;

export function mcpEventsReady() {
  return ready;
}

export async function startMcpEventsAfterMigrations({
  migrations,
  pool,
  encryptionKey = process.env.MCP_EVENTS_ENCRYPTION_KEY,
  startDispatcher = startMcpEventDispatcher,
} = {}) {
  await migrations;
  if (!encryptionKey) return async () => {};
  createSecretBox(encryptionKey);
  const stop = await startDispatcher(pool);
  ready = true;
  return async () => {
    ready = false;
    await stop();
  };
}
