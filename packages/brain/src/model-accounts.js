import { ACTIVE_CODEX_TEAMS } from './active-codex-teams.cjs';
export { ACTIVE_CODEX_TEAMS };

export const MODEL_ACCOUNTS = Object.freeze([
  ...ACTIVE_CODEX_TEAMS.map(name => ({
    account_id: `codex-${name}`, provider: 'codex', plan: 'team', host_alias: 'mmv',
    forwardable: false, forward_targets: [], credential_path: `~/.codex-${name}/auth.json`,
    runtime_account_id: name,
  })),
  { account_id: 'grok', provider: 'grok', plan: null, host_alias: 'mmv',
    forwardable: false, forward_targets: [], credential_path: '~/.grok/auth.json',
    runtime_account_id: 'grok' },
]);

const RUNTIME_TO_LEDGER = new Map(
  MODEL_ACCOUNTS.map((a) => [a.runtime_account_id, a.account_id]),
);
const LEDGER_TO_RUNTIME = new Map(
  MODEL_ACCOUNTS.map((a) => [a.account_id, a.runtime_account_id]),
);

export function runtimeToLedgerAccountId(runtimeId) {
  if (!runtimeId) return null;
  return RUNTIME_TO_LEDGER.get(runtimeId) ?? null;
}

export function ledgerToRuntimeAccountId(ledgerId) {
  if (!ledgerId) return null;
  return LEDGER_TO_RUNTIME.get(ledgerId) ?? null;
}

export const MODEL_ACCOUNT_STATUS = Object.freeze(['ok', 'unknown', 'rate_limited', 'key_expired', 'no_credential']);
