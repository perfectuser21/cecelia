import { currentRelease } from './poteto-playbooks.js';

// 仅经已鉴权的自然语言入口传入此内部能力；HTTP JSON 无法构造 Symbol。
export const trustedCodingInvestigation = Symbol('trusted-coding-investigation');
export const investigationSourcePrefix = 'coding-investigation:';
export const investigationRevision = currentRelease.revision;

export const trustedInvestigationContinuation = Symbol('trusted-investigation-continuation');
export const continuationSourcePrefix = 'coding-investigation-continuation:';
