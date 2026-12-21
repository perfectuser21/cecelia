"""Align only the provenance of the installed F1 contract with a live Brain candidate."""
from hashlib import sha256
from http.client import HTTPConnection
import json
import re
import subprocess
from urllib.parse import urlencode
from uuid import UUID

REPO = 'perfectuser21/cecelia'
SHA = re.compile('[a-f0-9]{40}')
IDENTITY = {'revision', 'source_set_sha256', 'activity_version_id', 'workflow_version_id', 'digest'}
ROOT = 'packages/brain/scripts/f1-authority/'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()


def github(path):
    return json.loads(subprocess.check_output(['gh', 'api', 'repos/' + REPO + '/' + path], timeout=45))


def candidate(pr, revision):
    require(type(pr) is int and pr > 0, 'F1 PR 编号无效')
    pull = github('pulls/' + str(pr))
    head, base = pull['head'], pull['base']
    require(pull['number'] == pr and pull['state'] == 'open' and pull['draft'] is False
            and head['repo']['full_name'] == base['repo']['full_name'] == REPO
            and base['ref'] == 'main' and base['sha'] == revision and SHA.fullmatch(head['sha'])
            and github('git/ref/heads/main')['object']['sha'] == revision, 'F1 不是当前主线的开放候选')
    return dict(repo=REPO, pr=pr, head=head['sha'], base=revision)


def read_authority(identity, token):
    # Direct loopback only. Do not use proxy settings, follow redirects or return raw errors.
    require(token and token.isascii() and token.isprintable(), '缺少有效的 Brain 内部授权')
    connection = HTTPConnection('127.0.0.1', 5221, timeout=10)
    try:
        path = '/api/brain/internal/coding-merge/candidate/authority?' + urlencode(identity)
        connection.request('GET', path, headers={'Authorization': 'Bearer ' + token})
        reply = connection.getresponse()
        require(reply.status == 200, 'Brain 未确认 F1 授权')
        result = json.loads(reply.read(65537))
    finally:
        connection.close()
    require(result['verdict'] == 'pass' and all(result[k] == v for k, v in identity.items())
            and str(UUID(result['task_id'])) == result['task_id'], 'F1 候选身份不符')
    return result['authority'], result['task_id']


def verify(authority):
    require(authority['schema_version'] == 'f1-authority/v1' and authority['admission_only'] is False
            and SHA.fullmatch(authority['revision']) and re.fullmatch('[a-f0-9]{64}', authority['source_set_sha256'])
            and all(str(UUID(authority[key])) == authority[key] for key in ('activity_version_id', 'workflow_version_id')),
            'F1 来源身份无效')
    body = {k:v for k,v in authority.items() if k not in ('digest', 'admission_only')}
    require(sha256(canonical(body)).hexdigest() == authority['digest'], 'F1 来源摘要不符')
    return canonical({k:v for k,v in authority.items() if k not in IDENTITY})


def align(profiles, git, repo, revision, pr, token):
    old = [json.loads(inputs['poteto-qa-cases.json'])['f1_authority'] for inputs in profiles.values()]
    require(len(old) == 2 and canonical(old[0]) == canonical(old[1]), 'F1 双层清单不一致')
    identity = candidate(pr, revision)
    current, task_id = read_authority(identity, token)
    require(verify(old[0]) == verify(current), '仅允许更新 F1 来源版本，不允许更改合同')
    git(repo, 'merge-base', '--is-ancestor', current['revision'], revision)
    for key, field, names in [('layers', 'driver_path', ['scripted', 'unexpected_observation', 'exploration']),
                              ('support_files', 'path', ['runtime', 'sandbox'])]:
        require(len(current[key]) == len(names), 'F1 来源缺件')
        for item, name in zip(current[key], names):
            path = ROOT + name + '.mjs'
            require(item[field] == path, 'F1 来源路径不符')
            for ref in {current['revision'], revision}:
                data = git(repo, 'show', ref + ':' + path)
                require(data and sha256(data).hexdigest() == item['content_sha256'], 'F1 文件与发行不符')
    require(identity == candidate(pr, revision), 'F1 候选在核对期间变化')
    return current, dict(identity, task_id=task_id, digest=current['digest'])
