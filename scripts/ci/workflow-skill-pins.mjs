// 与 Workspace deployment-fixed-source.mjs 的 workflowPins 保持相同的工作流范围。
const workflows=new Set([
 'douyin_video_discovery','douyin_video_processing','douyin_comment_scoring',
 'douyin_lead_outreach','douyin_inbox_review',
]);

export function parseWorkflowSkillPins(bytes){
 if(bytes===null)return {};
 let pins;
 try{pins=JSON.parse(bytes);}catch{throw Error('SKILL_CACHE_WORKFLOW_PINS_INVALID');}
 if(!pins||typeof pins!=='object'||Array.isArray(pins)||
    !Object.entries(pins).every(([name,sha])=>workflows.has(name)&&typeof sha==='string'&&/^[a-f0-9]{40}$/.test(sha))){
  throw Error('SKILL_CACHE_WORKFLOW_PINS_INVALID');
 }
 return pins;
}
