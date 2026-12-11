// 合成的 PR 文件，只供无网络 CLI 回归使用。
module.exports = () => {
  const budget = process.env.QA_CLI_FIXTURE_MODE === 'budget';
  const docs = Array.from({length:100}, (_, i) => ({filename:`docs/${i}.md`,
    patch:budget ? 'x'.repeat(16383) + '😀'.repeat(1000) : 'doc'}));
  return [...docs,
    {filename:'src/late.js', patch:budget ? ['@@ -0,0 +1,1 @@', '+export const note = \"真实源码完整\";', ''].join('\n') : 'late source'},
    ...(budget ? [{filename:'src/heavy.js', patch:['@@ -0,0 +1,1 @@', '+export const heavy = \"' + 'H'.repeat(20000) + '\";', ''].join('\n')}] : [])];
};
