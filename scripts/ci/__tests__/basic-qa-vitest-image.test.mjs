import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../../', import.meta.url));
const builder='packages/brain/scripts/fleet-worker/build-qa-vitest-image.py';
const revision=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();

test('四锁镜像拒绝把同一提交同时登记为基线和候选',()=>{
  const result=spawnSync('python3',[builder,revision,'sha256:'+'1'.repeat(64),revision,revision,'.'],
    {cwd:root,encoding:'utf8',env:{...process.env,DOCKER_HOST:'unix:///nonexistent/qa.sock'}});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/基线与候选不能相同/);
});

function checkPython(code) {
  execFileSync('python3',['-I','-c',`
import base64, hashlib, json, runpy, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
api=runpy.run_path(sys.argv[1])
case=unittest.TestCase()
with tempfile.TemporaryDirectory() as temp:
    tmp=Path(temp)
${code}`,builder],{cwd:root});
}

test('只复制锁定的官方缓存内容，缺包、摘要漂移和非官方来源均拒绝',()=>{
  checkPython(`
    data=b"fixture"
    digest=hashlib.sha512(data).digest()
    item=dict(resolved="https://registry.npmjs.org/fixture/-/fixture-1.tgz",
              integrity="sha512-"+base64.b64encode(digest).decode(),version="1")
    packages={}
    collect=api["collect"]
    collect({"node_modules/fixture":item},packages,("",))
    with case.assertRaisesRegex(ValueError,"依赖来源"):
        collect({"node_modules/fixture":dict(item,resolved="file:local")},{},("",))
    source=tmp/"cache"
    target=tmp/"target"
    copy=api["copy_cache"]
    with case.assertRaisesRegex(ValueError,"缺失 fixture@1"):
        copy(source,target,packages)
    h=digest.hex()
    file=source/"_cacache/content-v2/sha512"/h[:2]/h[2:4]/h[4:]
    file.parent.mkdir(parents=True)
    file.write_bytes(b"wrong")
    with case.assertRaisesRegex(ValueError,"摘要不符"):
        copy(source,target,packages)
    file.write_bytes(data)
    (source/".npmrc").write_text("not-an-install-input")
    copy(source,target,packages)
    case.assertEqual([f.read_bytes() for f in target.rglob("*") if f.is_file()],[data])
`);
});

test('分别解析根工作区与独立安装，单边升级和跨树版本混用均失败',()=>{
  checkPython(`
    prepare=api["prepare"]
    versions={"root":"5.1.2","solo":"5.1.2"}
    def read(*args):
        file=args[-1].split(":")[-1]
        if not file.endswith("package-lock.json"):
            return b"{}"
        root=file=="package-lock.json"
        prefix="packages/brain/" if root else ""
        packages={}
        for name in ("vitest","@vitest/coverage-v8","vite"):
            version=("6.4.6" if root else "8.4.4") if name=="vite" else versions["root" if root else "solo"]
            packages[prefix+"node_modules/"+name]=dict(version=version,
                resolved="https://registry.npmjs.org/"+name,
                integrity="sha512-"+base64.b64encode(hashlib.sha512(name.encode()).digest()).decode())
        return json.dumps({"packages":packages}).encode()
    with patch.dict(prepare.__globals__,git=read):
        result=prepare(tmp,"f"*40,"5.1.2",{})
        case.assertNotEqual(result["root"]["lock_sha256"],result["solo"]["lock_sha256"])
        case.assertEqual([result[k]["vite"] for k in versions],["6.4.6","8.4.4"])
        for kind in versions:
            versions[kind]="1.6.1"
            with case.assertRaisesRegex(ValueError,kind):
                prepare(tmp,"f"*40,"5.1.2",{})
            versions[kind]="5.1.2"
`);
});
