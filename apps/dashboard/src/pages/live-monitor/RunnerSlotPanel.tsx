import { useEffect, useState } from 'react';

interface RunnerSlot {
  slot: number;
  zone: string;
  active: boolean;
  occupied?: boolean;
  task_id?: string;
  task_title?: string | null;
  task_type?: string;
  account_id?: string | null;
  model?: string | null;
  duration_ms?: number | null;
}

interface RunnerZone {
  budget: number;
  used: number;
  slots: RunnerSlot[];
}

interface RunnerStatus {
  ok: boolean;
  total: number;
  zones: { user: RunnerZone; cecelia: RunnerZone; taskPool: RunnerZone };
  updated_at: string;
}

const ZONE_COLORS: Record<string, string> = {
  user:     '#818cf8',
  cecelia:  '#c084fc',
  taskPool: '#10b981',
};
const ZONE_LABELS: Record<string, string> = {
  user: '用户', cecelia: 'Cecelia', taskPool: '通用池',
};

function fmtDuration(ms: number | null | undefined): string {
  if (!ms) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function fmtModel(model: string | null | undefined): string {
  if (!model) return '?';
  if (model.includes('sonnet')) return 'SNT';
  if (model.includes('opus')) return 'OPS';
  if (model.includes('haiku')) return 'HKU';
  if (model.includes('minimax') || model.includes('mini')) return 'MNX';
  if (model.includes('gpt')) return 'GPT';
  return model.slice(0, 3).toUpperCase();
}

function SlotCard({ slot }: { slot: RunnerSlot }) {
  const zoneColor = ZONE_COLORS[slot.zone] ?? '#6e7681';
  if (!slot.active || !slot.occupied) {
    const label = slot.occupied ? '占用待核实' : slot.active ? '状态待核实' : '空闲';
    return (
      <div style={{
        padding: '5px 7px', borderRadius: 6,
        border: '1px solid #21262d', background: '#0d1117',
        display: 'flex', alignItems: 'center', gap: 4, minHeight: 28,
      }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#21262d', flexShrink: 0 }} />
        <span style={{ fontSize: 8, color: '#8b949e', fontFamily: 'monospace' }}>{label}</span>
      </div>
    );
  }
  const acct = slot.account_id ? slot.account_id.replace('account', 'AC') : '?';
  return (
    <div aria-label="运行中" style={{
      padding: '5px 7px', borderRadius: 6,
      border: `1px solid ${zoneColor}40`, background: `${zoneColor}0d`,
      display: 'flex', flexDirection: 'column', gap: 2, minHeight: 28,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <span style={{ width: 6, height: 6, borderRadius: '50%', background: zoneColor, flexShrink: 0, boxShadow: `0 0 5px ${zoneColor}80` }} />
        <span style={{ fontSize: 8, fontFamily: 'monospace', color: zoneColor, fontWeight: 700 }}>{acct}</span>
        <span style={{ fontSize: 8, fontFamily: 'monospace', color: '#6e7681', marginLeft: 'auto' }}>{fmtModel(slot.model)}</span>
        {slot.duration_ms != null && (
          <span style={{ fontSize: 7, color: '#484f58', fontFamily: 'monospace' }}>{fmtDuration(slot.duration_ms)}</span>
        )}
      </div>
      {slot.task_title && (
        <div style={{ fontSize: 8, color: '#8b949e', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 120 }}>
          {slot.task_title.length > 22 ? slot.task_title.slice(0, 21) + '…' : slot.task_title}
        </div>
      )}
    </div>
  );
}

export function RunnerSlotPanel() {
  const [status, setStatus] = useState<RunnerStatus | null>();

  useEffect(() => {
    let controller: AbortController;
    async function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      const { signal } = request;
      const timeout = setTimeout(() => request.abort(), 9000);
      try {
        const response = await fetch('/api/brain/runner-status', { signal });
        const data = response.ok ? await response.json() : null;
        if (!signal.aborted) setStatus(data?.ok ? data : null);
      } catch {
        if (signal === controller.signal) setStatus(null);
      } finally {
        clearTimeout(timeout);
      }
    }
    refresh();
    const interval = setInterval(refresh, 10000);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, []);

  if (!status) return <div>{status === null ? '槽位状态不可用' : '加载中…'}</div>;

  const zones: Array<[string, RunnerZone]> = [
    ['user', status.zones.user],
    ['cecelia', status.zones.cecelia],
    ['taskPool', status.zones.taskPool],
  ];
  const used = zones.reduce((sum, [, zone]) => sum + zone.used, 0);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ fontSize: 11, color: '#c9d1d9' }}>
        <span>占用 {used} / 有效容量 {status.total}</span>
        {used > status.total && <strong style={{ color: '#f0883e' }}> 超载 {used - status.total}</strong>}
      </div>
      {zones.map(([zoneName, zone]) => (
        <div key={zoneName}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
            <span style={{ fontSize: 8, fontWeight: 700, color: ZONE_COLORS[zoneName], letterSpacing: 1, fontFamily: 'monospace' }}>
              {ZONE_LABELS[zoneName]}
            </span>
            <span style={{ fontSize: 8, color: '#484f58', fontFamily: 'monospace' }}>{zone.used}/{zone.budget}</span>
            <div style={{ flex: 1, height: 1, background: '#21262d' }} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 4 }}>
            {zone.slots.map(slot => <SlotCard key={slot.slot} slot={slot} />)}
          </div>
        </div>
      ))}
    </div>
  );
}
