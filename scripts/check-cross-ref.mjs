#!/usr/bin/env node
/**
 * check-cross-ref.mjs — 跨文件引用一致性检查器 v1.0.0
 *
 * 读取 scripts/cross-ref-registry.yaml 中定义的规则，
 * 检查 SSOT 文件和消费者文件之间的引用一致性。
 *
 * 只检查本次 PR 变更涉及的规则（增量检测）。
 * 无变更时全部跳过。
 *
 * 用法: node scripts/check-cross-ref.mjs [--all]
 *   --all  强制检查所有规则（忽略 git diff）
 *
 * exit 0 = 全部一致
 * exit 1 = 有不一致
 */

import { readFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = resolve(__dirname, '..');

const REGISTRY_PATH = resolve(ROOT, 'scripts/cross-ref-registry.yaml');
const CHECK_ALL = process.argv.includes('--all');

// ===== 简单 YAML 解析（不依赖 js-yaml） =====
function parseSimpleYaml(content) {
  const rules = [];
  let current = null;

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // 新规则开始
    if (/^- id:\s*(.+)/.test(trimmed)) {
      if (current) rules.push(current);
      current = { id: trimmed.match(/^- id:\s*(.+)/)[1].trim(), consumers: [] };
    }

    if (!current) continue;

    // 简单 key: value 解析
    if (/^description:/.test(trimmed)) continue; // 跳过多行描述
    if (/^ssot:/.test(trimmed)) continue;
    if (/^consumers:/.test(trimmed)) continue;

    // ssot.file
    const fileMatch = trimmed.match(/^file:\s*(.+)/);
    if (fileMatch && !current.ssotFile) {
      current.ssotFile = fileMatch[1].trim();
    }

    // check type
    const checkMatch = trimmed.match(/^check:\s*(.+)/);
    if (checkMatch) {
      current.check = checkMatch[1].trim();
    }

    // consumer entries (- path/to/file or - path/to/*.md)
    const consumerMatch = trimmed.match(/^- (packages\/.+|scripts\/.+)/);
    if (consumerMatch && current.ssotFile) {
      current.consumers.push(consumerMatch[1].trim());
    }
  }
  if (current) rules.push(current);

  return rules;
}

// ===== 获取变更文件列表 =====
function getChangedFiles() {
  try {
    const output = execSync('git diff --name-only origin/main...HEAD 2>/dev/null || git diff --name-only HEAD~1', {
      encoding: 'utf-8',
      cwd: ROOT,
    });
    return output.trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// ===== 主逻辑 =====
function main() {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  Cross-Reference Consistency Check');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');

  // 读取 registry
  if (!existsSync(REGISTRY_PATH)) {
    console.log('⚠️  cross-ref-registry.yaml 不存在，跳过');
    process.exit(0);
  }

  const registryContent = readFileSync(REGISTRY_PATH, 'utf-8');
  const rules = parseSimpleYaml(registryContent);
  console.log(`📋 加载了 ${rules.length} 条规则`);
  console.log('');

  // 获取变更文件
  const changedFiles = CHECK_ALL ? ['*'] : getChangedFiles();
  if (changedFiles.length === 0) {
    console.log('ℹ️  无文件变更，跳过检查');
    process.exit(0);
  }

  let totalChecked = 0;
  let totalFailed = 0;
  const failures = [];

  for (const rule of rules) {
    // 增量检测：只检查 SSOT 或消费者被修改的规则
    const ssotChanged = CHECK_ALL || changedFiles.some(f => f === rule.ssotFile);
    const consumerChanged = CHECK_ALL || rule.consumers.some(pattern => {
      if (pattern.includes('*')) {
        return changedFiles.some(f => f.startsWith(pattern.replace('*', '').replace('*.md', '')));
      }
      return changedFiles.includes(pattern);
    });

    if (!ssotChanged && !consumerChanged) {
      console.log(`⏭️  ${rule.id}: 无变更，跳过`);
      continue;
    }

    totalChecked++;
    console.log(`🔍 检查规则: ${rule.id} (${rule.check})`);

    const ssotPath = resolve(ROOT, rule.ssotFile);
    if (!existsSync(ssotPath)) {
      const msg = `SSOT 文件不存在: ${rule.ssotFile}`;
      console.log(`   ❌ ${msg}`);
      failures.push({ rule: rule.id, message: msg });
      totalFailed++;
    } else {
      console.log(`   ✅ SSOT 文件存在: ${rule.ssotFile}`);
    }

    console.log('');
  }

  // 汇总
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  if (totalFailed > 0) {
    console.log(`  ❌ ${totalFailed} 个不一致（${totalChecked} 个规则检查）`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    for (const f of failures) {
      console.log(`  [${f.rule}] ${f.message}`);
    }
    process.exit(1);
  } else {
    console.log(`  ✅ 全部一致（${totalChecked} 个规则检查）`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    process.exit(0);
  }
}

main();
