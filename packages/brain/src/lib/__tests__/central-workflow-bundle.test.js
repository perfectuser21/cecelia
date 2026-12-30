import {it,expect,vi} from 'vitest';
import {centralFixture} from '../../__tests__/fixtures/central-workflow.js';
import {readFixedImplementationBinding,createFixedGitReadSession} from '../../workflow-authoring/fixed-git-source.js';
import {CENTRAL_REPO,readCentralWorkflow} from '../central-workflow-bundle.js';
import {implementationGitHubUrl,refreshImplementationSnapshot} from '../implementation-ci-snapshot.js';
import {preparePilotManifestAdvance} from '../implementation-ci-pilot-manifest.js';
import {syncActivityContracts} from '../../activity-contract-sync.js';

it('固定档案和方法从同一发布包读回，原件与派生来源分别核实',async()=>{
  const f=centralFixture(),readArtifact=vi.fn(f.readArtifact);
  const opts={readArtifact,gitSession:createFixedGitReadSession()};
  const [profile,skill]=f.workflow.definition_bindings;
  const [host,method]=await Promise.all([profile,skill].map(b=>readFixedImplementationBinding(b,opts)));
  expect(host.bytes).toEqual(f.files.get(profile.path));
  expect(host.resolved_source).toBeUndefined();
  expect(method.resolved_source).toEqual({repo:CENTRAL_REPO,revision:f.revision,path:'business-skills/zenithjoy/'+skill.path});
  method.bytes.fill(0);
  expect((await readFixedImplementationBinding(skill,opts)).bytes).toEqual(f.files.get(skill.path));
  expect(readArtifact).toHaveBeenCalledTimes(1);
  await expect(readFixedImplementationBinding({...skill,resolved_source:{...method.resolved_source,path:skill.path}},opts))
    .rejects.toMatchObject({code:'CENTRAL_BUNDLE_ORIGIN'});
  await expect(readFixedImplementationBinding(f.workflow.verification_files[0],opts))
    .rejects.toMatchObject({code:'CENTRAL_BUNDLE_BINDING'});
  await expect(readFixedImplementationBinding({...skill,digest:'sha256:'+'0'.repeat(64)},opts))
    .rejects.toMatchObject({code:'CENTRAL_BUNDLE_BINDING'});
  await expect(readFixedImplementationBinding(skill,{...opts,deadline:0})).rejects.toMatchObject({code:'CENTRAL_BUNDLE_DEADLINE'});
});

it.each([
  ['IDENTITY',f=>f.workflow.workflow='another_flow'],
  ['COMPONENT',f=>f.files.delete(f.workflow.workflow_skill.path)],
  ['COMPONENT',f=>f.bundle.components.push(f.bundle.components[2])],
  ['PROFILE',f=>f.workflow.runtime.timeout_ms++],
  ['VERIFICATION',f=>f.workflow.verification_source.revision=f.revision],
  ['VERIFICATION',f=>f.workflow.verification_source.version='9.9.9'],
  ['FILE',f=>f.workflow.shared_capabilities.inspect=['records.dedup']],
  ['BINDINGS',f=>f.workflow.verification_files.pop()],
  ['ORIGIN',f=>f.bundle.source_origins[f.revision+':'+f.workflow.workflow_skill.path].revision='e'.repeat(40)],
])('重新算清单摘要也拒绝错误的 %s',async(reason,change)=>{
  const f=centralFixture();
  change(f);
  f.seal();
  await expect(readCentralWorkflow(f.key,f.revision,{readArtifact:f.readArtifact})).rejects.toMatchObject({code:'CENTRAL_BUNDLE_'+reason});
});

it('取包出错不污染重试，同一读会话不能复用另一提交',async()=>{
  const f=centralFixture(),readArtifact=vi.fn(f.readArtifact).mockRejectedValueOnce(Error('断开'));
  const opts={readArtifact};
  await expect(readCentralWorkflow(f.key,f.revision,opts)).rejects.toThrow('断开');
  expect((await readCentralWorkflow(f.key,f.revision,opts)).document).toEqual(f.document);
  await expect(readCentralWorkflow(f.key,'f'.repeat(40),opts)).rejects.toMatchObject({code:'CENTRAL_BUNDLE_RECEIPT'});
  expect(readArtifact).toHaveBeenCalledTimes(3);
});

it('中央来源不能自动接管旧登记或未经授权刷新，不得回退到浮动版本',async()=>{
  const q={repo:CENTRAL_REPO,scope:'zenithjoy',revision:'a'.repeat(40)};
  const query=vi.fn().mockResolvedValue({rows:[]}),fetchFn=vi.fn();
  expect(implementationGitHubUrl(q.repo)).toBe('https://api.github.com/repos/'+q.repo+'/commits/main');
  await expect(syncActivityContracts({query},{repo:q.repo,fetchFn})).rejects.toThrow('固定版本');
  await expect(refreshImplementationSnapshot({query},q,{allowRepos:[],fetchFn})).rejects.toMatchObject({status:503});
  expect(query).not.toHaveBeenCalled();
  await expect(refreshImplementationSnapshot({query},q,{allowRepos:[q.repo],fetchFn})).rejects.toMatchObject({code:'IMPLEMENTATION_CI_SCOPE_REPOSITORY_MISSING'});
  query.mockResolvedValueOnce({rows:[{repo:'zenithjoy-pilot-source',adapter_config:{source_repo:'perfectuser21/zenithjoy-workspace'}}]});
  await expect(preparePilotManifestAdvance({query},q)).rejects.toMatchObject({code:'IMPLEMENTATION_CI_PILOT_MAPPING_CHANGED'});
  expect(fetchFn).not.toHaveBeenCalled();
});
