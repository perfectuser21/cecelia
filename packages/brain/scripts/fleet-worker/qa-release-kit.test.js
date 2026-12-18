import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const program = fileURLToPath(new URL('./poteto-qa-release.py', import.meta.url));

it('生成逐版本复核包，拒绝篡改和覆盖，绝不产出批准文件', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import importlib.util,sys,tempfile
from pathlib import Path
spec=importlib.util.spec_from_file_location('release',sys.argv[1])
r=importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    bundle=root/'bundle'
    for name in ('expected-probe-profile.json','expected-launcher-profile.json','source-and-incumbent.json'):
        r.put(bundle/'contract'/name,b'{}')
    r.put(bundle/'SHA256SUMS',b'inventory')
    pin=r.digest(b'inventory')
    identity=dict(pr=1,revision='a'*40,version='1.2.3',run=2,head='b'*40,parent='c'*40,tree='d'*40)
    tools={'inactive-install.py':b'installer','qa-cutover.cjs':b'cutover'}
    out=root/'review'
    r.write_review(bundle,out,pin,identity,tools)
    assert {p.name for p in out.iterdir()}=={'IDENTITY.json','SHA256SUMS','expected-probe-profile.json',
      'expected-launcher-profile.json','source-and-incumbent.json','REVIEW.json',*tools}
    assert r.json.loads((out/'IDENTITY.json').read_text())=={k:identity[k] for k in ('revision','pr','run','version')}
    assert r.json.loads((out/'REVIEW.json').read_text())['bundle_sha256']==pin
    try:r.write_review(bundle,out,pin,identity,tools)
    except FileExistsError:pass
    else:raise AssertionError('覆盖旧包')
    for changes in ({'APPROVED-SHA256SUMS':b''},{'../bad':b''}):
        try:r.write_review(bundle,root/'bad',pin,identity,{**tools,**changes})
        except ValueError:pass
        else:raise AssertionError('额外文件')
    (bundle/'SHA256SUMS').write_bytes(b'changed')
    try:r.write_review(bundle,root/'bad',pin,identity,tools)
    except ValueError:pass
    else:raise AssertionError('清单漂移')
    assert not (root/'bad').exists()
`, program], {encoding:'utf8'});
  expect(result.status, result.stderr).toBe(0);
});

it('与主线逐文件核对，依赖镜像更新不得夹带用例或程序改动', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import importlib.util,sys,tempfile
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('release',sys.argv[1])
r=importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
with tempfile.TemporaryDirectory() as tmp:
    native,bundle=Path(tmp)/'native',Path(tmp)/'bundle'
    for root,image in [(native,'base'),(bundle,'next')]:
        binding={'base':'base','image':'next','lock_sha256':'lock'}
        r.put(root/'contract/source-and-incumbent.json',r.packed({} if root==native else {'brain_image':binding}))
        for lane in ['launcher','probe']:
            cases=r.packed({'cases':[],'image':image})
            r.put(root/'release'/lane/'poteto-qa-cases.json',cases)
            r.put(root/'contract'/f'expected-{lane}-profile.json',r.packed({'artifacts':{'poteto-qa-cases.json':r.digest(cases)}}))
    with patch.object(r,'check_image') as inspect:
        r.compare_release(native,bundle,'lock')
        inspect.assert_called_once_with(binding,'lock')
        for path in ['extra','release/probe/poteto-qa-cases.json','contract/source-and-incumbent.json']:
            (bundle/path).write_bytes(b'{"unexpected":1}')
            try:r.compare_release(native,bundle,'lock')
            except ValueError:pass
            else:raise AssertionError(path)
            if path=='extra':(bundle/path).unlink()
`, program], {encoding:'utf8'});
  expect(result.status, result.stderr).toBe(0);
});
