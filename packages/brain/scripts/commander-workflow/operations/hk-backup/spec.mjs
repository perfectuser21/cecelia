export const WORKFLOW_KEY = 'canvas_backup_volume_compare_maintenance';
export const ACTIVITY_KEY = 'verify_backup_volume_compare';
export const PERMISSION = 'canvas_hk_backup_isolated_validate';
export const SOURCE = Object.freeze({
  repository: 'perfectuser21/zenithjoy-toonflow',
  revision: 'd099d780ad5c0fe76b54cc63a5ddf0034090d7a8',
  tree: 'd8c1c71fb5b94ec228b13dea92426d0973c149b2',
  path: 'deploy/delivery/backupVolume.py',
  blob: '0bf0292ccd86e18c8b24f74b0a3d3212a887d470',
  sha256: '47e48666336713f8123269c43197d9dcd8c10263acb3387ecc0c50c3144f4390',
});
export const MIB = 1024 * 1024;
export const VOLUME_BYTES = 27648851968;
export const MIN_NONZERO_MIB = 3878;
export const COMPARE_MS = 60_000;
export const THAW_MS = 300_000;
export const VALIDATION_INPUT = Object.freeze({
  volume_bytes: VOLUME_BYTES,
  fixture_profile: 'canvas-hk-expanded-backup-25_75gib',
  min_nonzero_mib_blocks: MIN_NONZERO_MIB,
  compare_timeout_seconds: COMPARE_MS / 1000,
  independent_thaw_seconds: THAW_MS / 1000,
});
export const UUID = '^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$';
export const SHA256 = '^[a-f0-9]{64}$';
