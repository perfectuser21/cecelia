/** 历史 queueDepth 保留全部待办。只有启动候选参与当前压力判断。 */
export function queueHistoryEntries([type, metric]) {
  if (type !== 'queueDepth' || metric.total === undefined) return [[type, metric]];
  const entries = [
    ['queueDepth', { value: metric.total, status: metric.totalStatus }],
    ['queueStartCandidates', metric],
  ];
  if (metric.tickDemand !== undefined) {
    entries.push(['queueTickDemand', { value: metric.tickDemand, status: metric.tickDemandStatus }]);
  }
  return entries;
}
