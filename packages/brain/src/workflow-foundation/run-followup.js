// 只决定原单核对范围。记录存在不等于动作生效，记录缺失也不能证明未执行。
export const categories = new Set(['platform','agent','workflow','skill','infrastructure','provider','data','unknown']);
const scopes = {
  effects: '有非收尾记录，001 查交接顺序，002 核对活动合同，004 对照动作账与独立读回',
  cleanup: '仅收尾记录，001 查停止位置，004 核对资源归还和此前动作账',
  trace: '无交件记录，002 查入口与首步，004 从宿主和动作账补证',
  uncertain: '完成疑点，004 复核原目标与实际读回',
};

function followup(completed,report,legacyKeys) {
  const review = report?.review;
  const reviewed = Array.isArray(review?.issues);
  const issues = reviewed ? review.issues.filter(i=>i?.recovered===false) : [];
  const goal_unmet = review?.goal_met===false;
  if (completed && !goal_unmet && !issues.length) return null;
  const keys = Array.isArray(report?.delivered_keys) ? report.delivered_keys : legacyKeys;
  const records = Array.isArray(keys) ? keys.filter(k=>typeof k==='string' && k.length) : [];
  const lane = completed ? 'uncertain' : !records.length ? 'trace'
    : records.every(k=>k==='cleanup') ? 'cleanup' : 'effects';
  // 活动名和复盘正文均不透传。序号从 1 开始，只在本次冻结定义内解释。
  const activities = Array.isArray(report?.activity_keys) ? report.activity_keys : [];
  const positions = new Set();
  const open = new Map();
  for (const issue of issues) {
    const position = typeof issue.activity_id==='string' ? activities.indexOf(issue.activity_id)+1 : 0;
    if (position) positions.add(position);
    // 0 为未归属，不能将它算作第一个活动。
    if (!open.has(position)) open.set(position,new Set());
    open.get(position).add(categories.has(issue.category) ? issue.category : 'unknown');
  }
  return {lane,missing_review:!reviewed,goal_unmet,unresolved:issues.length>0,positions,open};
}

export function followupNotes(report,receipts) {
  const item = followup(report.status==='completed',report,
    Array.isArray(receipts) ? receipts.map(r=>r?.activity_key) : []);
  if (!item) return [];
  const detail = [scopes[item.lane],item.missing_review && '缺复盘',item.goal_unmet && '目标未达',
    item.unresolved && '有未恢复问题',item.positions.size && '活动序号 '+[...item.positions].join('、'),
    '003 沿原单查首次偏离，只核证，不重放、不派单'].filter(Boolean).join('。');
  return [{kind:'note',title:'原主按冻结版本复核，不重放。'+scopes[item.lane],detail}];
}

export function summarizeFollowup(rows) {
  const counts = {effects:0,cleanup:0,trace:0,uncertain:0,missing_review:0,goal_unmet:0,unresolved:0,activities:{},open_by_activity:{}};
  for (const row of rows) {
    const item = followup(row.status==='success',row.report,row.legacy_keys);
    if (!item) continue;
    counts[item.lane]++;
    for (const key of ['missing_review','goal_unmet','unresolved']) if (item[key]) counts[key]++;
    for (const n of item.positions) counts.activities[n]=(counts.activities[n]??0)+1;
    for (const [position,kinds] of item.open) {
      const totals = counts.open_by_activity[position] ??= {};
      for (const kind of kinds) totals[kind] = (totals[kind]??0)+1;
    }
  }
  return counts;
}
