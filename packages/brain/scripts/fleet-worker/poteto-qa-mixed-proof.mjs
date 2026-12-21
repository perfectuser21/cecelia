// 隔离验证协议，不接收或生成正式签发回执。公钥、审查人和只读客户端由可信宿主注入。
import {createHash,verify} from 'node:crypto';
import {checkMixedReadback} from './poteto-qa-mixed-readback.mjs';

export async function checkMixedProof({context,reviewer,publicKey,get,evidence,proofs}) {
  const frozen=structuredClone(context);
  if (typeof reviewer!=='string' || !reviewer.trim() || reviewer.trim()!==reviewer
    || typeof frozen.developmentActor!=='string' || !frozen.developmentActor.trim()
    || reviewer===frozen.developmentActor.trim() || publicKey?.type!=='public'
    || publicKey.asymmetricKeyType!=='ed25519' || !Buffer.isBuffer(evidence) || !evidence.length) {
    throw Error('poteto_qa_sandbox_untrusted_input');
  }
  const inputs=structuredClone(proofs);
  const evidenceHash=createHash('sha256').update(evidence).digest('hex');
  function check(digest,stage,ref) {
    const sig=inputs?.[stage];
    if(typeof sig!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(sig))return false;
    const bytes=Buffer.from(sig,'base64url');
    const message=Buffer.from(JSON.stringify(['mixed-review-sandbox/v1',reviewer,digest,stage,ref]));
    return bytes.toString('base64url')===sig && verify(null,message,publicKey,bytes);
  }
  return checkMixedReadback({context:frozen,get,
    verifyPlan:({digest})=>check(digest,'plan',null),
    verifyBefore:({digest})=>check(digest,'before',evidenceHash),
    verifyAfter:({digest,merge})=>check(digest,'after',merge.merge_sha)});
}
