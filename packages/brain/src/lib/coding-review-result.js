function failed(summary) {
  return { status: 'AI Failed', result: { verdict: 'FAIL', summary } };
}

export function codingReviewResult(stdout, code) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    return failed('编码评审没有返回完整的 JSON 结论。');
  }
  if (!['PASS', 'FAIL'].includes(result?.verdict) ||
      typeof result.summary !== 'string' || !result.summary.trim()) {
    return failed('编码评审缺少有效的结论或摘要。');
  }
  if (result.verdict === 'FAIL') return { status: 'AI Failed', result };
  if (code !== 0) return failed('编码评审进程异常退出，无法确认通过。');
  return { status: 'AI Done', result };
}

export function initiativeVerificationResult(stdout, code) {
  if (code !== 0) return failed('项目验收进程异常退出。');
  try {
    const result = JSON.parse(stdout);
    if (['APPROVED', 'NEEDS_REVISION', 'REJECTED'].includes(result?.verdict)) {
      return { status: 'AI Done', result };
    }
  } catch {
    return failed('项目验收没有返回完整的 JSON 结论。');
  }
  return failed('项目验收缺少有效结论。');
}
