export class AuthorFailure extends Error {
  constructor(code, reason) {
    super('poteto_qa_case_author_' + reason);
    this.authorExitCode = code;
  }
}

export const fail = (code, reason) => { throw new AuthorFailure(code, reason); };

export function authorFailureExitCode(error) {
  return error instanceof AuthorFailure ? error.authorExitCode : 80;
}

export function transportUnavailable(error) {
  return ['ECONNREFUSED','ECONNRESET','ETIMEDOUT','EPIPE','ENETUNREACH','EAI_AGAIN',
    'UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes(
    error?.code ?? error?.cause?.code) || ['AbortError','TimeoutError'].includes(error?.name);
}

export async function readContextData(read) {
  try { return await read(); } catch (error) {
    if (transportUnavailable(error) || error?.message === 'poteto_qa_ledger_read_unavailable')
      fail(82,'context_unavailable');
    throw error;
  }
}
