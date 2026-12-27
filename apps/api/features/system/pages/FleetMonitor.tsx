import GpuStatus, {type GpuObservation} from './GpuStatus';
import { useState, useEffect, useCallback } from 'react';
import {
  Server,
  Cpu,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Wifi,
  WifiOff,
  Clock,
  MapPin,
  Loader2,
} from 'lucide-react';

type StudioDisk = { status: 'missing' } | {
  status: 'fresh' | 'stale';
  machineId: string;
  sampledAt: string;
  totalBytes: number;
  availableBytes: number;
  deltaBytes: number | null;
  alert: boolean;
  agents: { agent: string; bytes: number }[];
  unknownBytes: number;
  partial: boolean;
};

interface ServerStats {
  id: string;
  name: string;
  location: string;
  tailscapeIp: string;
  publicIp: string | null;
  role: string;
  status: 'online' | 'offline';
  error?: string;
  gpu?: GpuObservation;
  studioDisk?: StudioDisk;
  cpu: {
    cores: number;
    model: string | null;
    loadAvg1: number | null;
    loadAvg5: number | null;
    loadAvg15: number | null;
    usagePercent: number;
  } | null;
  memory: {
    totalGB: number;
    usedGB: number | null;
    usagePercent: number;
  } | null;
  disk: {
    total: string | null;
    used: string | null;
    freeBytes?: number;
    scope?: 'execution_paths';
    usagePercent: number;
  } | null;
  uptime: number | null;
  platform: string | null;
  hostname: string | null;
}

interface FleetResponse {
  servers: ServerStats[];
  summary: { total: number; online: number; offline: number };
  timestamp: number;
}

function formatUptime(seconds: number | null): string {
  if (!seconds || seconds <= 0) return 'N/A';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function getUsageColor(percent: number): string {
  if (percent >= 90) return 'text-red-400';
  if (percent >= 70) return 'text-yellow-400';
  return 'text-emerald-400';
}

function getUsageBarColor(percent: number): string {
  if (percent >= 90) return 'bg-red-500';
  if (percent >= 70) return 'bg-yellow-500';
  return 'bg-emerald-500';
}

function UsageBar({ percent, label }: { percent: number; label: string }) {
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs">
        <span className="text-slate-400">{label}</span>
        <span className={getUsageColor(percent)}>{percent}%</span>
      </div>
      <div className="h-1.5 bg-slate-700 rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all duration-500 ${getUsageBarColor(percent)}`}
          style={{ width: `${Math.min(percent, 100)}%` }}
        />
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  const size = Math.abs(bytes);
  if (size >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (size >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (size >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function StudioDiskReport({ server }: { server: ServerStats }) {
  if (server.id !== 'us-mac-m4') return null;
  const report = server.studioDisk;
  if (!report || report.status === 'missing' || report.machineId !== server.id) {
    return <div className="mb-3 text-xs text-slate-400">磁盘日报缺失</div>;
  }
  const delta = report.deltaBytes;
  return (
    <section aria-label="磁盘日报" className="mb-3 space-y-2 rounded-md bg-slate-900/60 p-3 text-xs text-slate-300 tabular-nums">
      <div className="flex flex-wrap justify-between gap-1 font-medium">
        <span className="text-white">磁盘日报</span>
        {report.status === 'stale' && <span className="text-amber-400">样本已过期</span>}
        {report.alert && <span className="text-red-400">磁盘增长异常</span>}
      </div>
      <time className="block text-slate-400" dateTime={report.sampledAt}>
        {report.sampledAt.slice(0, 19).replace('T', ' ')} UTC
      </time>
      <div className="flex flex-wrap justify-between gap-1">
        <span>总量 {formatBytes(report.totalBytes)}</span>
        <span>可用 {formatBytes(report.availableBytes)}</span>
      </div>
      <div className="flex flex-wrap justify-between gap-1">
        <span>已用空间较昨日</span>
        <span className={report.alert ? 'text-red-400' : ''}>
          {delta === null ? '暂无对比样本' : `${delta > 0 ? '+' : ''}${formatBytes(delta)}`}
        </span>
      </div>
      <h4 className="border-t border-slate-700 pt-2 text-slate-400">受管目录占用（按 Brain 责任角色）</h4>
      {report.partial && <div className="text-amber-400">目录扫描或归属读取不完整</div>}
      {report.agents.length === 0 && <div>无可确认的责任 Agent</div>}
      <ul className="space-y-1">
        {report.agents.map(({ agent, bytes }) => (
          <li key={agent} className="flex justify-between"><span>{agent}</span>{formatBytes(bytes)}</li>
        ))}
        <li className="flex justify-between"><span>未知或共享</span>{formatBytes(report.unknownBytes)}</li>
      </ul>
    </section>
  );
}

function ServerCard({ server }: { server: ServerStats }) {
  const isOnline = server.status === 'online';

  return (
    <div
      className={`rounded-lg border p-4 transition-all ${
        isOnline
          ? 'bg-slate-800/50 border-slate-700 hover:border-slate-600'
          : 'bg-slate-900/50 border-red-900/30 opacity-75'
      }`}
    >
      {/* Header */}
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2">
          <Server className={`w-4 h-4 ${isOnline ? 'text-emerald-400' : 'text-red-400'}`} />
          <div>
            <h3 className="text-sm font-medium text-white">{server.name}</h3>
            <div className="flex items-center gap-1 text-xs text-slate-500">
              <MapPin className="w-3 h-3" />
              {server.location}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {isOnline ? (
            <Wifi className="w-3.5 h-3.5 text-emerald-400" />
          ) : (
            <WifiOff className="w-3.5 h-3.5 text-red-400" />
          )}
          <span className={`text-xs font-medium ${isOnline ? 'text-emerald-400' : 'text-red-400'}`}>
            {isOnline ? 'Online' : 'Offline'}
          </span>
        </div>
      </div>

      {/* Role */}
      <div className="mb-3">
        <span className="text-xs px-2 py-0.5 rounded-full bg-slate-700/50 text-slate-300">
          {server.role}
        </span>
      </div>

      <GpuStatus gpu={server.gpu} />
      <StudioDiskReport server={server} />

      {isOnline && server.cpu && server.memory && server.disk ? (
        <>
          {/* CPU */}
          <div className="space-y-2.5 mb-3">
            <div className="flex items-center gap-1.5 text-xs text-slate-400 mb-1">
              <Cpu className="w-3 h-3" />
              <span>{server.cpu.cores} cores</span>
              {server.cpu.loadAvg1 != null && <span>load {server.cpu.loadAvg1}/{server.cpu.loadAvg5}/{server.cpu.loadAvg15}</span>}
            </div>
            <UsageBar percent={server.cpu.usagePercent} label="CPU" />
          </div>

          {/* Memory */}
          <div className="space-y-2.5 mb-3">
            <div className="flex items-center gap-1.5 text-xs text-slate-400 mb-1">
              <MemoryStick className="w-3 h-3" />
              <span>{server.memory.usedGB == null ? `总内存 ${server.memory.totalGB.toFixed(1)} GB` : `${server.memory.usedGB}GB / ${server.memory.totalGB}GB`}</span>
            </div>
            <UsageBar percent={server.memory.usagePercent} label={server.memory.usedGB == null ? '内存压力' : 'Memory'} />
          </div>

          {/* Disk */}
          <div className="space-y-2.5 mb-3">
            <div className="flex items-center gap-1.5 text-xs text-slate-400 mb-1">
              <HardDrive className="w-3 h-3" />
              <span>{server.disk.scope === 'execution_paths'
                ? `执行数据路径最小可用 ${server.disk.freeBytes == null ? '未知' : `${(server.disk.freeBytes / 1024 ** 3).toFixed(1)} GiB`}`
                : `${server.disk.used ?? '未知'} / ${server.disk.total ?? '未知'}`}</span>
            </div>
            <UsageBar percent={server.disk.usagePercent} label={server.disk.scope === 'execution_paths' ? '执行数据路径最高占用' : 'Disk'} />
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between text-xs text-slate-500 pt-2 border-t border-slate-700/50">
            <div className="flex items-center gap-1">
              <Clock className="w-3 h-3" />
              <span>up {formatUptime(server.uptime)}</span>
            </div>
            <span className="text-slate-600">{server.tailscapeIp}</span>
          </div>
        </>
      ) : (
        <div className="text-xs text-slate-500 py-4 text-center">
          {server.error || 'Connection failed'}
        </div>
      )}
    </div>
  );
}

export default function FleetMonitor() {
  const [data, setData] = useState<FleetResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdate, setLastUpdate] = useState<string>('');
  const [failed, setFailed] = useState(false);

  const fetchData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);

    try {
      const res = await fetch('/api/brain/infra-status/servers');
      if (!res.ok) throw new Error('fleet unavailable');
      const json = await res.json();
      setFailed(false);
      setData(json);
      setLastUpdate(new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' }));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
    const interval = setInterval(() => fetchData(true), 30000);
    return () => clearInterval(interval);
  }, [fetchData]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64 text-slate-400">
        <Loader2 className="w-6 h-6 animate-spin mr-2" />
        Loading fleet status...
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      {/* Summary Bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <Server className="w-5 h-5 text-blue-400" />
            Fleet Status
          </h2>
          {data?.summary && (
            <div className="flex items-center gap-3 text-sm">
              <span className="text-emerald-400">{data.summary.online} online</span>
              {data.summary.offline > 0 && (
                <span className="text-red-400">{data.summary.offline} offline</span>
              )}
              <span className="text-slate-500">/ {data.summary.total} total</span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-slate-500">
            {lastUpdate && `更新于 ${lastUpdate}`}
          </span>
          <button
            onClick={() => fetchData(true)}
            disabled={refreshing}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-300 bg-slate-700 rounded-md hover:bg-slate-600 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {failed && (
        <div role="status" className="text-sm text-amber-400">
          {data ? '刷新失败，当前显示上次数据' : '无法获取设备状态'}
        </div>
      )}
      {/* Server Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        {data?.servers.map((server) => (
          <ServerCard key={server.id} server={server} />
        ))}
      </div>
    </div>
  );
}
