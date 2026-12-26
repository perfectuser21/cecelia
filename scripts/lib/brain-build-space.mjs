import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

const trusted = stat => stat.uid === process.getuid() && !(stat.mode & 0o022);
const amount = value => typeof value === 'string' && /^(0|[1-9]\d{0,15})$/.test(value) && Number.isSafeInteger(Number(value));

function readLog(path) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (!trusted(stat) || !stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 ** 2) return;
        const data = Buffer.alloc(stat.size + 1);
        if (readSync(fd, data) !== stat.size || fstatSync(fd).ctimeMs !== stat.ctimeMs) return;
        return data.toString('utf8', 0, stat.size);
    } finally {
        closeSync(fd);
    }
}

function measuredDrop(lines, identity, snapshotReserve) {
    if (lines.length !== 5) return;
    const before = /^\[staging-probe\] phase=build filesystem=([0-9a-f]+) available_kib=(\d+) reserve_bytes=(\d+)$/.exec(lines[0]);
    const running = /^RELEASE_STAGE ([0-9a-f]{40}) build running - (-|[a-f0-9-]{36})$/.exec(lines[1]);
    const built = /^RELEASE_STAGE ([0-9a-f]{40}) build passed (sha256:[a-f0-9]{64}) (\S+)$/.exec(lines[2]);
    const failure = /^\[staging-probe\] phase=us_import (\{.*\})$/.exec(lines[3]);
    const stopped = /^RELEASE_STAGE ([0-9a-f]{40}) us_import (?:mac|candidate)_capacity (sha256:[a-f0-9]{64}) (\S+)$/.exec(lines[4]);
    if (!before || !running || !built || !failure || !stopped || running[1] !== built[1] ||
        running[2] !== built[3] || stopped[1] !== built[1] || stopped[2] !== built[2] || stopped[3] !== built[3]) return;

    const after = JSON.parse(failure[1]);
    if (after.filesystem_id !== before[1] || identity !== `${after.daemon_id}:${after.filesystem_id}` ||
        ![before[2], before[3], after.database_bytes, after.available_bytes, after.required_bytes, after.shortfall_bytes].every(amount)) return;
    const start = BigInt(before[2]) * 1024n, end = BigInt(after.available_bytes);
    const required = snapshotReserve(BigInt(after.database_bytes)) + 1n;
    if (start > Number.MAX_SAFE_INTEGER || start <= BigInt(before[3]) || start <= end || end % 1024n ||
        required !== BigInt(after.required_bytes) || required <= end || required - end !== BigInt(after.shortfall_bytes)) return;
    return start - end;
}

export function recentBuildSpace(dir, identity, snapshotReserve) {
    try {
        const parent = lstatSync(dir);
        if (!parent.isDirectory() || !trusted(parent)) return;
        const now = Date.now();
        const names = readdirSync(dir).filter(name => {
            const match = /^cecelia-deploy-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z\.log$/.exec(name);
            if (!match) return false;
            const age = now - Date.parse(`${match[1]}:${match[2]}:${match[3]}.${match[4]}Z`);
            return age >= 0 && age <= 3600000;
        }).sort().reverse();
        for (const source of names.slice(0, 8)) {
            const text = readLog(join(dir, source));
            if (text === undefined) return;
            const lines = text.split('\n').filter(line => /^(\[staging-probe\]|RELEASE_STAGE \S+ (build|us_import) )/.test(line));
            if (!lines.some(line => line.includes(' build passed ') || line.startsWith('[staging-probe] phase=us_import'))) continue;
            const bytes = measuredDrop(lines, identity, snapshotReserve);
            return bytes ? { bytes, source } : undefined;
        }
    } catch {
        return;
    }
}
