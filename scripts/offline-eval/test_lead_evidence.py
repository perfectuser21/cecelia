import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from lead_evidence import observe


class LeadEvidenceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.run = Path(temp.name).resolve() / str(uuid4())
        self.root = self.run / 'workflow-agent/workspace/evidence'
        self.root.mkdir(parents=True)
        self.file = self.root / 'cleanup-video-readback.txt'
        self.video = dict(video_id='v', line_key='line', judgment_config=dict(run_id=self.run.name))
        self.total = dict(line_key='line', harvest_batch=self.run.name, count=0)
        self.write_rows()

    def write_rows(self):
        self.file.write_text(json.dumps(self.video) + '\n' + json.dumps(self.total))

    def test_zero_and_batch(self):
        (self.run / 'manifest.json').write_text(json.dumps(dict(run=dict(
            run_id=self.run.name, input=dict(business=dict(comment_limit=1))))))
        self.assertEqual(observe(self.run), dict(kind='collection', count=0, target=1,
                         identity_verified=False, batch_match=True, comment=None, source=None))
        self.total['harvest_batch'] = str(uuid4())
        self.write_rows()
        self.assertFalse(observe(self.run)['batch_match'])

    def test_no_follow(self):
        real = self.file.rename(self.root / 'other')
        self.file.symlink_to(real)
        self.assertEqual(observe(self.run), {})
        self.file.unlink()
        real.rename(self.file)
        directory = self.root.rename(self.run / 'other')
        self.root.symlink_to(directory)
        self.assertEqual(observe(self.run), {})

    def test_ambiguous_or_incomplete(self):
        folder = self.root / 'mark_leads'
        folder.mkdir()
        (folder / 'readback.json').write_text('{"valid":true}')
        self.assertEqual(observe(self.run), {})
        self.file.unlink()
        self.assertEqual(observe(self.run), {})

    def test_large_or_duplicate(self):
        self.file.write_bytes(self.file.read_bytes() + b' ' * 262144)
        self.assertEqual(observe(self.run), {})
        self.write_rows()
        self.file.write_text(self.file.read_text().replace('"count":', '"count":1,"count":'))
        self.assertEqual(observe(self.run), {})

    def test_collection_requires_original_artifacts(self):
        self.file.unlink()
        folder = self.root / 'collection'
        folder.mkdir()
        artifacts = {}
        for key in ('panel copied pasted address profile reopened returned avatar_action '
                    'reopen_action return_action reopen_native_log').split():
            data = f'{key} example_name account_id profile_link'.encode()
            (folder / key).write_bytes(data)
            artifacts[key] = dict(path='evidence/collection/' + key,
                                  sha256=hashlib.sha256(data).hexdigest())
        checks = dict.fromkeys(artifacts, True)
        checks.update(profile_identity=True, reopened_identity=True, native_new_activity=True,
                      avatar_click_in_bounds=True, record_matches=True, same_batch_count=True)
        (folder / 'verification.json').write_text(json.dumps(checks))
        rec = dict(run_id=self.run.name, batch=self.run.name, line_key='x', artifacts=artifacts,
                   comment_author='commenter', reopen_url='profile_link')
        row = dict(id=str(uuid4()), harvest_batch=self.run.name, recipient_evidence=rec,
                   line_key='x', nickname='example_name', douyin_id='account_id', profile_url='profile_link')
        (folder / 'readback.jsonl').write_text(json.dumps(row) + '\n' +
                                               json.dumps(dict(ids=[row['id']], count=1)))
        self.assertTrue(observe(self.run)['identity_verified'])
        (folder / 'profile').write_bytes(b'altered example_name account_id profile_link')
        self.assertFalse(observe(self.run)['identity_verified'])

    def test_scoring_checks_order_and_account(self):
        self.file.unlink()
        folder = self.root / 'mark_leads'
        folder.mkdir()
        common = dict(nickname='example_name', profile_url='url', comment_body='text',
                      source_video='video', line_key='x')
        lead = dict(id=str(uuid4()), douyin_id='account_id', **common)
        comment = dict(id=str(uuid4()), intent_grade='A', score_run=self.run.name, line_key='x')
        links = dict(lead_id=lead['id'], comment_id=comment['id'], source_run=str(uuid4()))
        payload = dict(**common, **links, run=self.run.name, scoring_run=self.run.name,
                       qualification=dict(status='passed'), target_douyin_id='account_id', intent_grade='A')
        digest = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        order = dict(**links, payload=payload, payload_sha256=digest, qualification_status='passed',
                     run_tag=self.run.name, line_key='x', id=str(uuid4()))
        data = dict(lead=[lead], outbox=[order], comment=[comment], valid=True, computed_payload_sha256=digest)

        def read():
            (folder / 'readback.json').write_text(json.dumps(data))
            return observe(self.run)

        facts = read()
        self.assertTrue(facts['identity_verified'])
        self.assertNotIn('example_name', str(facts))
        self.assertNotIn(comment['id'], str(facts))
        lead['douyin_id'] = 'wrong'
        self.assertFalse(read()['identity_verified'])
        lead['douyin_id'] = 'account_id'
        order['lead_id'] = str(uuid4())
        self.assertFalse(read()['identity_verified'])
        order['lead_id'] = lead['id']
        order['source_run'] = str(uuid4())
        self.assertFalse(read()['batch_match'])
        order['source_run'] = links['source_run']
        payload['extra'] = 'changing digest'
        self.assertFalse(read()['identity_verified'])
