import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function scopedTests(root, directory) {
  const files = [];
  function visit(relative) {
    let entries;
    try { entries = readdirSync(resolve(root, relative), { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' && relative === directory) return; throw error; }
    for (const entry of entries) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith('.test.mjs')) files.push(path);
      else throw new Error(`受控新增测试路径无效：${path}`);
    }
  }
  visit(directory);
  return files.sort();
}
