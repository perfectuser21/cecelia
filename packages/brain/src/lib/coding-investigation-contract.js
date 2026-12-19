// 仅经已鉴权的自然语言入口传入此内部能力；HTTP JSON 无法构造 Symbol。
export const trustedCodingInvestigation = Symbol('trusted-coding-investigation');
export const investigationSourcePrefix = 'coding-investigation:';
export const investigationRevision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';

export const trustedInvestigationContinuation = Symbol('trusted-investigation-continuation');
export const continuationSourcePrefix = 'coding-investigation-continuation:';
