vi.mock('../../github-credentials.js',()=>({resolveGitHubToken:async()=>{throw Error('test credentials prohibited');}}));
beforeEach(()=>vi.stubGlobal('fetch',async()=>{throw Error('test network prohibited');}));
afterEach(()=>vi.unstubAllGlobals());
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { verifyManagedResumeGithub, readManagedResumeGithub } from '../managed-resume-github.js';

const input = {repo:'perfectuser21/cecelia', branch:'cp-test', base:'a'.repeat(40)};
const read = (ref, pulls) => async path => path.includes('/git/ref/') ? ref : path.includes('/branches/main') ? {commit:{sha:input.base}} : pulls;
describe('续接远端证据', () => {
  it('允许分支不存在或仍为原基线，且没有任何 PR', async () => {
    await expect(verifyManagedResumeGithub(input, read(null, []))).resolves.toMatchObject({branch_present:false});
    await expect(verifyManagedResumeGithub(input, read({object:{sha:input.base}}, []))).resolves.toMatchObject({branch_present:true});
  });
  it('拒绝分支变化、PR、响应不完整及无效身份', async () => {
    for (const [value, reader] of [[input,read({object:{sha:'b'.repeat(40)}},[])], [input,read(null,[{}])],
      [input,read(null,null)], [{...input,branch:'../../main'},read(null,[])]]) {
      await expect(verifyManagedResumeGithub(value,reader)).rejects.toThrow('MANAGED_RESUME_REMOTE_UNCONFIRMED');
    }
  });
  it('旧基线必须是当前主线祖先', async () => {
    const main='b'.repeat(40);
    const reader=async path=>path.includes('/git/ref/') ? null : path.includes('/pulls?') ? []
      : path.includes('/branches/main') ? {commit:{sha:main}}
      : {base_commit:{sha:input.base},merge_base_commit:{sha:input.base},status:'ahead'};
    await expect(verifyManagedResumeGithub(input,reader)).resolves.toMatchObject({main});
    await expect(verifyManagedResumeGithub(input,async path=>path.includes('/compare/')
      ? {base_commit:{sha:input.base},merge_base_commit:{sha:'c'.repeat(40)},status:'diverged'} : reader(path)))
      .rejects.toThrow('MANAGED_RESUME_REMOTE_UNCONFIRMED');
  });
  it('远端错误与分页不被解释为无产物', async () => {
    const response = {status:200,ok:true,headers:{get:()=>'<next>; rel="next"'},json:async()=>[]};
    await expect(readManagedResumeGithub(input,{tokenFn:async()=> 'fixture',fetchFn:async()=>response})).rejects.toThrow('MANAGED_RESUME_REMOTE_UNCONFIRMED');
    await expect(readManagedResumeGithub(input,{tokenFn:async()=> 'fixture',fetchFn:async()=>{throw Error('offline');}})).rejects.toThrow('offline');
  });
});
