import { foundationError, FOUNDATION_PROTOCOL } from './contracts.js';

const databaseId = value => typeof value === 'string' ? value.toLowerCase().replaceAll('-', '') : '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const populated = value => typeof value === 'string' && value.trim().length > 0;
const invalid = () => foundationError('notion_foundation_binding_unavailable', 400);

export function notionScopes(config, database, sourceTenant) {
  if (config === undefined) return [];
  let scopes;
  try { scopes = JSON.parse(config); } catch { throw invalid(); }
  if (!Array.isArray(scopes) || !scopes.every(scope => object(scope)
      && /^[a-f\d]{32}$/.test(databaseId(scope.source_database_id))
      && populated(scope.source_tenant_id) && populated(scope.tenant_id)
      && typeof scope.machine_id === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(scope.machine_id)
      && typeof scope.repo === 'string' && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(scope.repo)
      && (scope.environment === undefined || ['production','staging'].includes(scope.environment))
      && (scope.phone_registry_host === undefined || populated(scope.phone_registry_host))
      && (scope.fixed_input === undefined || object(scope.fixed_input)))) throw invalid();
  return scopes.filter(scope => databaseId(scope.source_database_id) === databaseId(database)
    && scope.source_tenant_id === sourceTenant);
}

export async function scopedFoundationBinding(pool, key, scopes, phone, allowMissing = false) {
  if (phone) {
    const device = await pool.query('SELECT host FROM phone_registry WHERE enabled AND serial=$1', [phone.serial]);
    if (device.rows.length !== 1) throw invalid();
    scopes = scopes.filter(scope => scope.phone_registry_host === device.rows[0].host);
  }
  const targets = [...new Set(scopes.map(scope => scope.machine_id + '/' + key))];
  const environments = [...new Set(scopes.map(scope => scope.environment ?? 'production'))];
  // 最新实际观测决定版本，兼容回滚；不能按发布时间取最近版本。
  const { rows } = await pool.query(`WITH actual AS (
    SELECT DISTINCT ON (payload->>'target',payload->>'environment')
      release_id, payload->>'target' AS target, payload->>'environment' AS environment
    FROM release_observations WHERE payload->>'environment'=ANY($4::text[])
      AND payload->>'target'=ANY($1::text[])
    ORDER BY payload->>'target', payload->>'environment', observed_at DESC, created_at DESC, id DESC
  )
  SELECT w.id AS workflow_id, r.id AS release_id, r.target, r.environment,
    definition->'payload'->'contract'->'runtime' AS runtime
  FROM actual a JOIN release_versions r ON r.id=a.release_id AND r.target=a.target
  CROSS JOIN LATERAL jsonb_array_elements(r.payload->'workflows') definition
  JOIN workflows w ON w.id::text=definition->>'workflow_id'
  WHERE r.environment=a.environment AND w.key=$2 AND w.status='active'
    AND jsonb_array_length(r.payload->'workflows')=1
    AND definition#>>'{payload,contract,runtime,kind}'=$3`, [targets, key, FOUNDATION_PROTOCOL, environments]);
  const matches = rows.flatMap(row => scopes.filter(scope => row.target === scope.machine_id + '/' + key
    && row.environment === (scope.environment ?? 'production')
    && row.runtime?.profile_ref?.repo === scope.repo).map(scope => ({ row, scope })));
  if (!matches.length && allowMissing) return null;
  if (matches.length !== 1) throw invalid();
  const [{ row, scope }] = matches;
  const fixed = { ...scope.fixed_input, tenant_id: scope.tenant_id };
  const fields = row.runtime.input_schema?.properties ?? {};
  if (phone && !Object.hasOwn(fields, 'phone_selection')) throw foundationError('foundation_input_schema_mismatch', 400);
  return {
    workflow_id: row.workflow_id, release_id: row.release_id, tenant_id: scope.tenant_id,
    fixed_input: { ...Object.fromEntries(Object.entries(fixed).filter(([field]) => Object.hasOwn(fields, field))),
      ...(phone ? { phone_selection: phone } : {}) },
    reserved_fields: [...Object.keys(fixed), 'company_id', 'binding_key', 'phone_selection'],
    native_scope: { environment: row.environment, machine_id: scope.machine_id, repo: scope.repo },
  };
}
