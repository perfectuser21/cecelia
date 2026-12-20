"""核对离线历史事实和匿名来源链。"""


def _index(cases):
    if not isinstance(cases, list) or not cases:
        raise ValueError("样本列表为空或格式错误")
    result = {}
    for case in cases:
        run = case.get("run") if isinstance(case, dict) else None
        if not isinstance(run, str) or not run.strip() or run in result:
            raise ValueError("运行标识缺失或重复")
        result[run] = case
    return result


_IDENTIFIERS = {"workflow", "version", "expected", "actual", "run",
                "comment", "source", "recovery_from"}


def _matches(expected, actual, aliases=None, field=None):
    if type(expected) is not type(actual):
        return False
    if isinstance(expected, dict):
        return expected.keys() == actual.keys() and all(
            _matches(value, actual[key], aliases, key) for key, value in expected.items())
    if isinstance(expected, list):
        return len(expected) == len(actual) and all(
            _matches(a, b, aliases, field) for a, b in zip(expected, actual))
    if aliases is not None and field in _IDENTIFIERS and isinstance(expected, str):
        if expected not in aliases:
            if not actual.strip() or actual in aliases.values():
                return False
            aliases[expected] = actual
        return aliases[expected] == actual
    return expected == actual


def verify_history(data, reference) -> int:
    """历史与合成样本恰好覆盖归档，历史事实逐字段与冻结副本一致。"""
    origin = data.get("origin") if isinstance(data, dict) else None
    if not isinstance(origin, dict) or origin.keys() != {"historical", "synthetic"}:
        raise ValueError("缺少样本来源分组或分组未知")
    cases = _index(data.get("cases"))
    frozen = _index(reference)
    for group in origin.values():
        if (not isinstance(group, list) or not group
                or any(not isinstance(run, str) for run in group)
                or len(set(group)) != len(group)):
            raise ValueError("来源分组为空、格式错误或存在重复")
    history = set(origin["historical"])
    if (history != frozen.keys() or not history <= cases.keys()
            or set(origin["synthetic"]) != cases.keys() - history):
        raise ValueError("样本来源与归档或历史清单不符")
    for run, expected in frozen.items():
        if not _matches(expected, cases[run]):
            raise ValueError("历史样本与冻结事实不符")
        facts = expected.get("facts")
        if not isinstance(facts, dict) or any(
                facts.get(key) is not None and (not isinstance(facts[key], str) or facts[key] not in history)
                for key in ("source", "recovery_from")):
            raise ValueError("历史样本引用了历史之外的运行")
    return len(history)


def match_source(cases, reference) -> int:
    """沿来源引用核对历史子集。相似候选之间必须共享同一套一一映射。"""
    index = _index(cases)
    frozen = _index(reference)
    targets = {case["facts"].get(key) for case in reference for key in ("source", "recovery_from")}
    targets.discard(None)
    if targets - frozen.keys():
        raise ValueError("历史引用链不完整")
    pending = sorted(frozen, key=lambda run: run in targets)
    stack = [(pending, {})]
    while stack:
        remaining, aliases = stack.pop()
        if not remaining:
            return len(frozen)
        run = next((k for k in remaining if k in aliases), remaining[0])
        options = [index.get(aliases[run])] if run in aliases else cases
        for candidate in options:
            mapping = aliases.copy()
            if candidate and _matches(frozen[run], candidate, mapping):
                stack.append(([k for k in remaining if k != run], mapping))
    raise ValueError("未找到与冻结历史一致的完整来源链")
