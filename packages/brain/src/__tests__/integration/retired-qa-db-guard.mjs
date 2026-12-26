export function assertRetiredQaDatabase(database, { CI, DB_NAME }) {
  if (database === DB_NAME && (database === 'cecelia_scratch' || (CI === 'true' && database === 'cecelia_test'))) return;
  throw new Error('退役 QA 回归仅允许 cecelia_scratch 或 CI 显式指定的 cecelia_test');
}
