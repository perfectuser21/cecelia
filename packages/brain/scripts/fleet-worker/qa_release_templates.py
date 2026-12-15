"""从固定的受保护发行模板生成待复核的逐提交工具，不安装、不签发。"""
from hashlib import sha256
from pathlib import Path
import re
import stat

ROOT = Path('/usr/local/libexec/cecelia/pstack-qa-rollout')
CUTOVER = ROOT / '020698df88818f03150f14a3ad5ddb038fd876bf/qa-cutover.cjs'
INSTALLER = ROOT / 'bbfbef0f912b8600cc1d6f884561b2edb2155d76/inactive-install.py'
CUTOVER_PIN = '050ad1119c0db750d0e334b5b3a2ca1090c2c44f763a5a8f478b035994ad2255'
INSTALLER_PIN = '33d145362c2d48a45e7efd1fbd4a2d466d829c86dad89ef7190dceff9e7626f8'
RUNNER_PIN = 'd2e05d02734a245b8df49a06687b56bcf8be726a5b86136ca3108c62b6ab4a9f'
FIELDS = {
    'head': 'approvedHead', 'parent': 'approvedParent', 'version': 'approvedVersion',
    'pr': 'approvedPr', 'revision': 'approvedRevision', 'tree': 'approvedTree', 'run': 'approvedCI',
}


def _trusted_bytes(path):
    for entry in (*reversed(path.parents), path):
        info = entry.lstat()
        expected = stat.S_ISREG if entry == path else stat.S_ISDIR
        if not expected(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('发行模板路径未受保护')
    return path.read_bytes()


def _template(path, pin):
    data = _trusted_bytes(path)
    if sha256(data).hexdigest() != pin:
        raise ValueError('发行模板摘要不符')
    return data.decode('utf-8')


def _validate(identity, incumbent, runner_sha):
    if type(identity) is not dict or identity.keys() != FIELDS.keys():
        raise ValueError('发行身份字段不符')
    for key in ('pr', 'run'):
        number = identity[key]
        if type(number) is not int or not 0 < number < 2**53:
            raise ValueError('无效的发行编号')
    for digest in (incumbent, identity['head'], identity['parent'], identity['revision'], identity['tree']):
        if type(digest) is not str or not re.fullmatch('[0-9a-f]{40}', digest):
            raise ValueError('无效的提交或目录树摘要')
    if incumbent == identity['revision']:
        raise ValueError('候选已生效')
    if type(runner_sha) is not str or not re.fullmatch('[0-9a-f]{64}', runner_sha):
        raise ValueError('无效的执行器摘要')
    version = identity['version']
    if type(version) is not str or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
        raise ValueError('无效的发行版本')


def _bind(text, name, value, suffix=''):
    pattern = rf"^{name} = (?:'[0-9a-f.]+'|[0-9]+){suffix}$"
    result, count = re.subn(pattern, f'{name} = {value!r}{suffix}', text, flags=re.MULTILINE)
    if count != 1:
        raise ValueError('模板声明缺失或重复')
    return result


def render(identity, incumbent, runner_sha) -> dict[str, bytes]:
    _validate(identity, incumbent, runner_sha)
    installer = _bind(_template(INSTALLER, INSTALLER_PIN), 'OLD_SHA', incumbent)
    cutover = _template(CUTOVER, CUTOVER_PIN)
    for key, field in FIELDS.items():
        cutover = _bind(cutover, 'const ' + field, identity[key], ';')
    cutover = _bind(cutover, 'const oldSha', incumbent, ';')
    if cutover.count(RUNNER_PIN) != 1:
        raise ValueError('模板执行器摘要缺失或重复')
    cutover = cutover.replace(RUNNER_PIN, runner_sha)
    return {INSTALLER.name: installer.encode(), CUTOVER.name: cutover.encode()}
