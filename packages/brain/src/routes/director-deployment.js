import { directorFailureStage, releaseDirector } from '../lib/director-release.js';

// 仅由通过部署令牌校验的 /deploy 调用。请求不接受注册来源或身份。
export async function handleDirectorDeployment(body, res, deployState, pool) {
  const {sha, mode, verify_f1} = body;
  if (!sha || mode !== 'director' || body.staging !== undefined || body.changed_paths !== undefined
      || (verify_f1 !== undefined && (verify_f1 !== true || Object.keys(body).sort().join(',') !== 'mode,sha,verify_f1'))) {
    return res.sendStatus(400);
  }
  try {
    const result = await releaseDirector(sha, deployState, verify_f1 ? {f1Pool:pool} : {});
    return res.json(result);
  } catch (error) {
    return res.status(503).json({error:'Director 发布或版本核验失败', stage:directorFailureStage(error)});
  }
}
