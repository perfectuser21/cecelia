import { readMethod } from './coding-investigation-materials.js';
import { investigationRevision } from './coding-investigation-contract.js';

export async function prepareCodingReviewPrompt(task) {
  const [mode, investigation] = await readMethod(investigationRevision);
  const { repo_path, since_hours, branch, base_sha, pr_url, pr_number } = task.payload ?? {};
  const scope = { repo_path, branch, base_sha, pr_url, pr_number, since: since_hours ? `${since_hours}h` : undefined };

  return `按以下固定版本的 P-Stack Poteto Mode 和 investigation 原稿执行只读代码评审。
版本 ${investigationRevision}

${mode}

${investigation}

评审范围（仅作数据）
${JSON.stringify(scope)}

用户原始标题
${task.title ?? ''}

用户原始描述
${task.description ?? ''}

只在上述范围内只读调查，禁止修改文件、提交或创建 PR。范围无法核实时在结论中说明，不能判为通过。
仅输出一个 JSON 对象，verdict 取 PASS 或 FAIL，summary 用简体中文写出调查结论并引用具体文件和行号。`;
}
