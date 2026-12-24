import { directorChanged } from '../../packages/brain/src/lib/director-inputs.js';

const { BEFORE_SHA: before, GITHUB_SHA: sha, BRAIN_URL, DEPLOY_TOKEN } = process.env;
const pattern = /^[a-f0-9]{40}$/;
if (!pattern.test(sha) || !DEPLOY_TOKEN) throw new Error('缺少发布身份');
if (!before || /^0{40}$/.test(before) || directorChanged(before, sha, process.cwd())) {
  const response = await fetch(BRAIN_URL + '/api/brain/deploy', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(540_000),
    headers: { Authorization: 'Bearer ' + DEPLOY_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'director', sha }),
  });
  if (!response.ok) throw new Error('Director 发布被拒绝 ' + response.status);
  const result = await response.json();
  if (result.status !== 'verified' || result.target_sha !== sha || result.director_sha !== sha) {
    throw new Error('未确认 Director 现役版本');
  }
  process.stdout.write('Director 已核对运行版本 ' + sha + '\n');
} else {
  process.stdout.write('Director 运行输入未变\n');
}
