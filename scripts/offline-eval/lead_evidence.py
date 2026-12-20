"""只读核验抖音单条采集、零采集清理与线索交接回执。"""
import hashlib
import json
import os
import stat
from pathlib import Path
from uuid import UUID


EVIDENCE = Path('workflow-agent/workspace/evidence')
ARTIFACTS = ('panel', 'copied', 'pasted', 'address', 'profile', 'reopened', 'returned',
             'avatar_action', 'reopen_action', 'return_action', 'reopen_native_log')
CHECKS = ('profile_identity', 'reopened_identity', 'native_new_activity',
          'avatar_click_in_bounds', 'record_matches', 'same_batch_count')


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _token(value):
    if not isinstance(value, str) or str(UUID(value)) != value:
        raise ValueError
    return _digest(value.encode())


def _read(path, limit=262144):
    if not path.is_absolute() or '..' in path.parts:
        raise ValueError
    flags = os.O_RDONLY | os.O_NOFOLLOW
    fd = os.open('/', flags | os.O_DIRECTORY)
    try:
        for part in path.parts[1:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        with os.fdopen(os.open(path.name, flags | os.O_NONBLOCK, dir_fd=fd), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                raise ValueError
            data = stream.read(limit + 1)
            if len(data) != info.st_size:
                raise ValueError
            return data
    finally:
        os.close(fd)


def _object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def _json(data):
    return json.loads(data.decode('utf-8'), object_pairs_hook=_object)


def _same(*values):
    return isinstance(values[0], str) and bool(values[0].strip()) and len(set(values)) == 1


def _zero(raw, run):
    video, total = map(_json, raw.splitlines())
    if type(total['count']) is not int or total['count'] != 0:
        raise ValueError
    match = (_same(run, total['harvest_batch'], video['judgment_config']['run_id'])
             and _same(video['line_key'], total['line_key']))
    return dict(kind='collection', count=0, batch_match=match, identity_verified=False,
                comment=None, source=None), video


def _recovery(run, row):
    root = run / EVIDENCE
    try:
        audit = _json(_read(root / 'resume-audit.json'))
    except FileNotFoundError:
        return {}
    prior = audit['original_run']
    token = _token(prior)
    zero, old = _zero(_read(run.parent / prior / EVIDENCE / 'cleanup-video-readback.txt'), prior)
    current = _json(_read(root / 'qualification/outputs.json'))
    video, = current['outputs']['Video']
    recipient = row['recipient_evidence']
    config = old['judgment_config']
    if not (prior != run.name and zero['batch_match'] and video['cached'] is True
            and audit['original_brain_status'] == 'failed'
            and _same(prior, video['judgment_run_id'], current['handoff']['source_run_id'])
            and _same(run.name, audit['current_run'], video['harvest_batch'], current['handoff']['run_id'])
            and _same(audit['current_task'], recipient['task_id'])
            and _same(audit['original_task'], config['task_id'])
            and _same(old['id'], video['id'])
            and _same(old['line_key'], video['line_key'], row['line_key'])
            and _same(old['video_id'], video['video_id'], recipient['video_id'])
            and _same(old['video_url'], video['video_url'], row['source_video_url'])
            and _same(config['audio_sha256'], video['audio_sha256'])):
        raise ValueError
    return dict(recovery_from=token)


def _collection(raw, run):
    row, total = map(_json, raw.splitlines())
    rec = row['recipient_evidence']
    root = run / EVIDENCE / 'collection'
    checks = _json(_read(root / 'verification.json'))
    if type(total['count']) is not int or total['count'] != 1 or total['ids'] != [row['id']]:
        raise ValueError
    match = _same(run.name, row['harvest_batch'], rec['batch'], rec['run_id'])
    verified = (_same(row['line_key'], rec['line_key'])
                and _same(row['profile_url'], rec['reopen_url'])
                and rec['comment_author'] == 'commenter'
                and all(checks[key] is True for key in ARTIFACTS + CHECKS))
    for key in ARTIFACTS:
        artifact = rec['artifacts'][key]
        name = Path(artifact['path']).name
        if artifact['path'] != 'evidence/collection/' + name or name in ('', '.', '..'):
            raise ValueError
        data = _read(root / name, 2097152)
        verified &= bool(data) and _digest(data) == artifact['sha256']
        if key in ('profile', 'reopened'):
            verified &= all(_same(row[k]) and row[k].encode() in data for k in ('nickname', 'douyin_id'))
        if key in ('address', 'pasted'):
            verified &= row['profile_url'].encode() in data
    return dict(kind='collection', count=1, batch_match=match, identity_verified=verified,
                comment=_token(row['id']), source=_token(row['harvest_batch']), **_recovery(run, row))


def _scoring(raw, run):
    data = _json(raw)
    lead, = data['lead']
    order, = data['outbox']
    comment, = data['comment']
    payload = order['payload']
    digest = _digest(json.dumps(payload, sort_keys=True, ensure_ascii=False, allow_nan=False,
                                separators=(',', ':')).encode())
    match = (_same(run, order['run_tag'], payload['run'], payload['scoring_run'], comment['score_run'])
             and _same(order['source_run'], payload['source_run']) and order['source_run'] != run)
    _token(order['id'])
    _token(lead['id'])
    verified = (data['valid'] is True
                and _same(digest, order['payload_sha256'], data['computed_payload_sha256'])
                and _same(lead['id'], order['lead_id'], payload['lead_id'])
                and _same(comment['id'], order['comment_id'], payload['comment_id'])
                and _same(comment['intent_grade'], payload['intent_grade'])
                and _same('passed', order['qualification_status'], payload['qualification']['status'])
                and _same(lead['line_key'], order['line_key'], payload['line_key'], comment['line_key'])
                and _same(lead['douyin_id'], payload['target_douyin_id'])
                and all(_same(lead[k], payload[k]) for k in
                        ('nickname', 'profile_url', 'comment_body', 'source_video')))
    return dict(kind='scoring', count=1, batch_match=match, identity_verified=verified,
                comment=_token(comment['id']), source=_token(order['source_run']))


def observe(run_dir: Path) -> dict:
    """仅支持单条交接和单条或零条采集。格式不明、证据不可读时不推断。"""
    try:
        _token(run_dir.name)
        receipts = {}
        for key in ('collection/readback.jsonl', 'cleanup-video-readback.txt', 'mark_leads/readback.json'):
            try:
                receipts[key] = _read(run_dir / EVIDENCE / key)
            except FileNotFoundError:
                pass
        (key, raw), = receipts.items()
        if key.startswith('mark_leads'):
            return _scoring(raw, run_dir.name)
        if key.startswith('collection'):
            facts = _collection(raw, run_dir)
        else:
            facts, _ = _zero(raw, run_dir.name)
        try:
            manifest = _json(_read(run_dir / 'manifest.json'))['run']
        except FileNotFoundError:
            return facts
        facts['batch_match'] &= manifest['run_id'] == run_dir.name
        target = manifest['input']['business'].get('comment_limit')
        if type(target) is int and target > 0:
            facts['target'] = target
        return facts
    except (OSError, ValueError, AttributeError, TypeError, KeyError, RecursionError):
        return {}
