const ACTIVE_CODEX_TEAMS = Object.freeze(['team1', 'team6']);

// 旧桥授权不含受管编码专用的 team6。
const LEGACY_BRIDGE_TEAMS = Object.freeze(ACTIVE_CODEX_TEAMS.filter(id => id === 'team1'));

module.exports = { ACTIVE_CODEX_TEAMS, LEGACY_BRIDGE_TEAMS };
