import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const modulePath = fileURLToPath(new URL('./qa_release_templates.py', import.meta.url));

it('只替换逐提交发行字段，同一输入得到相同结果，保留其他校验', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', String.raw`
import importlib.util, sys
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('templates', sys.argv[1])
t = importlib.util.module_from_spec(spec)
spec.loader.exec_module(t)
identity = dict(head='a'*40, parent='b'*40, version='1.445.520', pr=7284,
                revision='c'*40, tree='d'*40, run=49471179720)
incumbent = 'e'*40
runner = 'f'*64
old_runner = 'd2e05d02734a245b8df49a06687b56bcf8be726a5b86136ca3108c62b6ab4a9f'
def template(data, old, digest):
    fields = ['approvedHead','approvedParent','approvedVersion','approvedPr','approvedRevision',
              'approvedTree','approvedCI','oldSha']
    lines = [f'const {k} = {v!r};' for k,v in zip(fields, [*data.values(), old])]
    return ('\n'.join(lines) + "\n    '" + digest + "');\nvalidateOfficial();\n").encode()
base = dict(head='1'*40, parent='2'*40, version='1.2.3', pr=99, revision='3'*40, tree='4'*40, run=71)
js = template(base, '5'*40, old_runner)
py = ("OLD_SHA = '" + '6'*40 + "'\nprotected()\n").encode()
def rejected(fn):
    try: fn()
    except ValueError: return
    raise AssertionError('应拒绝不合法输入')
with patch.object(t, '_trusted_bytes', side_effect=lambda path: js if path.suffix == '.cjs' else py):
    rejected(lambda: t.render(identity, incumbent, runner))
    from hashlib import sha256
    with patch.object(t, 'CUTOVER_PIN', sha256(js).hexdigest()), patch.object(t, 'INSTALLER_PIN', sha256(py).hexdigest()):
        result = t.render(identity, incumbent, runner)
        assert result == t.render(identity, incumbent, runner)
        assert result == {'qa-cutover.cjs': template(identity, incumbent, runner),
                          'inactive-install.py': py.replace(b'6'*40, incumbent.encode())}
        for key,value in [('version',"1.2.3';"),('pr',True),('run',0),('head','a'*39),('extra',4)]:
            rejected(lambda: t.render({**identity,key:value}, incumbent, runner))
        rejected(lambda: t.render(identity, incumbent, 'f'*63))
        rejected(lambda: t.render(identity, identity['revision'], runner))
`, modulePath], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
});
