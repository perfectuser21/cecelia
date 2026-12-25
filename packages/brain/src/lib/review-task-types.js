import { REVIEW_ISOLATION_TASK_TYPES, RETIRED_REVIEW_TYPES } from './task-type-registry.js';

// 旧评审仍可回传结果，失败不计入通用执行器熔断。新派发只认现役注册表。
export const REVIEW_TASK_TYPES = Object.freeze([...REVIEW_ISOLATION_TASK_TYPES, ...RETIRED_REVIEW_TYPES]);
