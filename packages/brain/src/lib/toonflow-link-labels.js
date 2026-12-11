export function reviewLinkLabels(value) {
  const labels = value?.labels;
  return Object.keys(value ?? {}).length === 1 && Array.isArray(labels) && labels.length > 0 && labels.length <= 12
    && new Set(labels).size === labels.length && labels.every(label => typeof label === 'string' && label.trim() === label
      && label.length > 0 && label.length <= 100 && !/[[\]\r\n]/u.test(label)) ? labels : null;
}
