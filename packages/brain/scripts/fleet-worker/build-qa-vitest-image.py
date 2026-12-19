#!/usr/bin/env python3
"""从本机正式运行依赖镜像和锁包缓存构建双安装、双版本离线验收镜像。"""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

BASE = 'sha256:aeaf290525a623a2182fdce5376ca914e9de2d0b1bab0ba18d7d07b9ea379033'
NODE = 'sha256:cdd118721c84cb988c39e9db3aba276f3abdb06719263629c2010866dad6ecf4'
NODE_SHA = 'bb71f797d1b3d156d012c59b152c413cf7d4940156cafcde28f1731201ceaf1c'
BRAIN = 'packages/brain'
WORKSPACES = (BRAIN, 'packages/mcp-readonly', 'apps/api', 'apps/dashboard')
LABEL = 'org.cecelia.qa.'

DOCKERFILE = r"""
ARG TOOLS=scratch
ARG RUNTIME=scratch
FROM ${TOOLS} AS install
WORKDIR /opt/qa-vitest
COPY cache /cache
COPY trees ./
RUN set -eu; \
    echo "__NODE_SHA__  /usr/local/bin/node" | sha256sum -c -; \
    test "$(node -v)" = v22.23.5; test "$(npm -v)" = 10.8.2; \
    for side in base head; do for mode in root solo; do ( \
      cd "$side/$mode"; \
      if [ "$mode" = solo ]; then cd packages/brain; set -- --workspaces=false; else set --; fi; \
      npm ci --include=dev --include=optional --offline --cache=/cache --ignore-scripts --no-audit --no-fund "$@"; \
      if [ "$mode" = root ]; then cd packages/brain; fi; \
      node -e 'const [side, mode] = process.argv.slice(1); \
        const expected = require("/opt/qa-vitest/manifest.json")[side][mode]; \
        for (const [key, pkg] of Object.entries({vitest:"vitest",coverage:"@vitest/coverage-v8",vite:"vite"})) { \
          const file = require.resolve(pkg + "/package.json"); \
          if (!file.startsWith("/opt/qa-vitest/"+side+"/"+mode+"/") || require(file).version !== expected[key]) throw Error(pkg); \
        }' "$side" "$mode"; \
    ); done; done
FROM ${RUNTIME}
COPY --from=install /usr/local/bin/node /opt/qa22/node
COPY --from=install /opt/qa-vitest /opt/qa-vitest
""".replace('__NODE_SHA__', NODE_SHA)


def check(condition, message):
    if not condition:
        raise ValueError(message)


def git(*args):
    return subprocess.check_output(['git', '--no-replace-objects', *args])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def image_info(image):
    check(re.fullmatch('sha256:[a-f0-9]{64}', image), '需要完整本机镜像 ID')
    info, = json.loads(subprocess.check_output(['docker', 'image', 'inspect', image]))
    check(info['Id'] == image and info['Os'] == 'linux' and info['Architecture'] == 'arm64',
          '本机镜像身份或平台不符')
    return info


def collect(lock, packages, locations):
    for path, item in lock.items():
        if path in locations:
            continue
        if item.get('link'):
            check(item['resolved'] in locations, '未知工作区链接')
            continue
        check(item.get('resolved', '').startswith('https://registry.npmjs.org/'), '依赖来源不符')
        integrity = item.get('integrity', '')
        check(integrity.startswith('sha512-'), '需要 SHA512 完整性摘要')
        digest = base64.b64decode(integrity[7:], validate=True)
        check(len(digest) == 64, 'SHA512 摘要长度不符')
        if item.get('optional') and any(target not in item.get(key, [target])
                                        for key, target in [('os', 'linux'), ('cpu', 'arm64'), ('libc', 'glibc')]):
            continue
        packages[digest.hex()] = path.split('node_modules/')[-1] + '@' + item['version']


def prepare(root, revision, expected, packages):
    record = {'revision': revision}
    for mode in ('root', 'solo'):
        folder = root / mode
        for location in ('', *WORKSPACES):
            (folder / location).mkdir(parents=True, exist_ok=True)
            files = ('package.json', 'package-lock.json') if location in ('', BRAIN) else ('package.json',)
            for name in files:
                path = Path(location) / name
                (folder / path).write_bytes(git('show', f'{revision}:{path}'))
        solo = mode == 'solo'
        raw = (folder / (BRAIN if solo else '') / 'package-lock.json').read_bytes()
        lock = json.loads(raw)['packages']
        collect(lock, packages, ('',) if solo else ('', *WORKSPACES))

        def version(name):
            key = 'node_modules/' + name
            return lock.get(BRAIN + '/' + key, lock.get(key, {})).get('version')

        info = dict(lock_sha256=sha(raw), vitest=version('vitest'),
                    coverage=version('@vitest/coverage-v8'), vite=version('vite'))
        check(info['vitest'] == info['coverage'] == expected and info['vite'],
              f'{mode} 需要 Vitest 与 coverage-v8 同为 {expected}')
        record[mode] = info
    return record


def copy_cache(source, destination, packages):
    missing = []
    for digest, package in packages.items():
        rel = Path('_cacache/content-v2/sha512') / digest[:2] / digest[2:4] / digest[4:]
        if not (source / rel).is_file():
            missing.append(package)
            continue
        data = (source / rel).read_bytes()
        check(hashlib.sha512(data).hexdigest() == digest, '缓存摘要不符 ' + package)
        target = destination / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    check(not missing, '离线缓存缺失 ' + ', '.join(missing))


def build(args, work):
    check(args.base != args.head, '基线与候选不能相同')
    for revision in (args.release, args.base, args.head):
        check(re.fullmatch('[a-f0-9]{40}', revision)
              and git('rev-parse', revision + '^{commit}').decode().strip() == revision, '需要完整 Git 提交')
    lock = sha(git('show', args.release + ':package-lock.json'))
    runtime = image_info(args.image)
    labels = runtime['Config']['Labels'] or {}
    check(labels.get(LABEL + 'base') == BASE and labels.get(LABEL + 'lock') == lock
          and LABEL + 'vitest' not in labels, '生产依赖镜像与发布根锁不匹配')
    tools = image_info(NODE)
    check(runtime['RepoTags'] and tools['RepoTags'], '构建镜像缺少本机标签')
    packages = {}
    trees = work / 'trees'
    manifest = dict(release=args.release, image=args.image, node='22.23.5', npm='10.8.2',
                    node_sha256=NODE_SHA, tools=NODE,
                    base=prepare(trees / 'base', args.base, '1.6.1', packages),
                    head=prepare(trees / 'head', args.head, '5.1.2', packages))
    copy_cache(args.cache, work / 'cache', packages)
    raw = json.dumps(manifest, sort_keys=True, indent=2).encode() + b'\n'
    (trees / 'manifest.json').write_bytes(raw)
    (work / 'Dockerfile').write_text(DOCKERFILE)
    identity = work / 'id'
    subprocess.run(['docker', 'build', '--pull=false', '--network=none', '--platform=linux/arm64',
                    '--build-arg', 'TOOLS=' + tools['RepoTags'][0] + '@' + NODE,
                    '--build-arg', 'RUNTIME=' + runtime['RepoTags'][0] + '@' + args.image,
                    '--label', LABEL + 'vitest=' + sha(raw), '--iidfile', str(identity), str(work)],
                   stdout=sys.stderr, check=True)
    result = image_info(identity.read_text().strip())
    layers = runtime['RootFS']['Layers']
    check(result['RootFS']['Layers'][:len(layers)] == layers
          and result['Config']['Labels'] == {**labels, LABEL + 'vitest': sha(raw)}, '镜像继承校验失败')
    print(result['Id'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ('release', 'image', 'base', 'head'):
        parser.add_argument(field)
    parser.add_argument('cache', type=Path)
    try:
        with tempfile.TemporaryDirectory(prefix='qa-vitest-') as directory:
            build(parser.parse_args(), Path(directory))
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
