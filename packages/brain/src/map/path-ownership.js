export const MAX_PATH_LENGTH = 1024;

export function pathOwnedCapabilities(file, projectionCapabilities) {
  const candidates = [];
  for (const node of projectionCapabilities) {
    const attributes = node.attributes && typeof node.attributes === 'object'
      ? node.attributes : {};
    const exactPaths = Array.isArray(attributes.exact_paths) ? attributes.exact_paths : [];
    const prefixes = Array.isArray(attributes.path_prefixes) ? attributes.path_prefixes : [];
    if (exactPaths.includes(file)) candidates.push({ node, score: MAX_PATH_LENGTH + 1 });
    for (const prefix of prefixes) {
      if (typeof prefix === 'string' && prefix && file.startsWith(prefix)) {
        candidates.push({ node, score: prefix.length });
      }
    }
  }
  const best = Math.max(0, ...candidates.map(item => item.score));
  return candidates.filter(item => item.score === best).map(item => item.node);
}
