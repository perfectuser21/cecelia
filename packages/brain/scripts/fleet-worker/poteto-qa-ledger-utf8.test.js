import { expect, it } from 'vitest';
import { createPotetoQaLedger } from './poteto-qa-ledger.mjs';

function readChunks(chunks) {
  const ledger = createPotetoQaLedger({
    brainUrl:'http://localhost:5221', brainToken:'fixture', githubToken:'fixture',
    fetchFn:async () => new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    })),
  });
  return ledger.readGitHub('/repos/example/project/pulls/2/files?per_page=100&page=2');
}

it('逐字节读取合法跨块 UTF-8，保留原文中的替换字符', async () => {
  const data = [{filename:'目录/工作流.js',patch:'+🧪�'}];
  const chunks = Array.from(Buffer.from(JSON.stringify(data)), byte => Uint8Array.of(byte));
  await expect(readChunks(chunks)).resolves.toEqual(data);
});

it.each([[0xe4,0x80], [0xc0,0xaf], [0xed,0xa0,0x80], [0xff]])(
  '跨块非法 UTF-8 即使替换后仍是合法 JSON 也必须拒绝，首字节 %i', async (...bytes) => {
    const chunks = [Buffer.from('{"patch":"'), ...bytes.map(byte=>Uint8Array.of(byte)), Buffer.from('"}')];
    await expect(readChunks(chunks)).rejects.toThrow('poteto_qa_ledger_read_unavailable');
  });
