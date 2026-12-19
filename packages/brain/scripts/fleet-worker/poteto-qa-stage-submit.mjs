#!/usr/bin/env node
import { createHash } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const registrarSocket = '/usr/local/var/run/cecelia/poteto-qa-registration.sock';
const requestLimit = 360000;
const responseLimit = 4096;
const requestTimeoutMs = 10000;
const base64url = /^[A-Za-z0-9_-]+$/u;

async function submitStageEnvelope(envelope, socketPath, endpoint, mustEcho) {
  if (typeof envelope?.body !== 'string' || envelope.body.length > requestLimit
    || typeof envelope.signature !== 'string' || envelope.signature.length !== 86
    || !base64url.test(envelope.body) || !base64url.test(envelope.signature)
    || Object.keys(envelope).length !== 2) throw Error('qa_stage_submit_invalid_envelope');
  const body = Buffer.from(envelope.body, 'base64url');
  if (body.toString('base64url') !== envelope.body) throw Error('qa_stage_submit_invalid_envelope');
  const expected = createHash('sha256').update(body).digest('hex');
  const requestBody = JSON.stringify(envelope);
  if (Buffer.byteLength(requestBody) > requestLimit) throw Error('qa_stage_submit_invalid_envelope');

  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath, path: endpoint, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(requestBody) },
    }, response => {
      if (response.statusCode !== 200) {
        const unavailable = response.statusCode === 429 || response.statusCode >= 500;
        reject(Error(unavailable ? 'qa_stage_submit_unavailable' : 'qa_stage_submit_rejected'));
        request.destroy();
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > responseLimit) {
          reject(Error('qa_stage_submit_registration_unconfirmed'));
          request.destroy();
        }
        else chunks.push(chunk);
      });
      response.once('error', () => reject(Error('qa_stage_submit_unavailable')));
      response.once('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks));
          const receipt = result?.receipt_sha256;
          if (!/^[a-f0-9]{64}$/.test(receipt ?? '') || (mustEcho && receipt !== expected)) throw Error('receipt mismatch');
          resolve({ receipt_sha256: receipt });
        } catch { reject(Error('qa_stage_submit_registration_unconfirmed')); }
      });
    });
    const timer = setTimeout(() => request.destroy(Error('qa_stage_submit_unavailable')), requestTimeoutMs);
    request.once('close', () => clearTimeout(timer));
    request.once('error', () => reject(Error('qa_stage_submit_unavailable')));
    request.end(requestBody);
  });
}

export const submitStageApproval = (envelope, socketPath = registrarSocket) =>
  submitStageEnvelope(envelope, socketPath, '/v1/stage', true);

export const submitStageDecision = (envelope, socketPath = registrarSocket) =>
  submitStageEnvelope(envelope, socketPath, '/v1/stage-decision', false);

async function main() {
  if (process.argv.length !== 2) throw Error('qa_stage_submit_arguments');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > requestLimit) throw Error('qa_stage_submit_invalid_envelope');
    chunks.push(chunk);
  }
  const result = await submitStageApproval(JSON.parse(Buffer.concat(chunks)));
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await main(); }
  catch {
    process.stderr.write('qa_stage_submit_unconfirmed\n');
    process.exitCode = 1;
  }
}
