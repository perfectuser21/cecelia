import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';

export interface CodexAccountUsage {
  primaryUsedPct: number | null;
  primaryResetSeconds: number | null;
  secondaryUsedPct: number | null;
  secondaryResetSeconds: number | null;
  tokenExpired: boolean;
  verdict: 'usable' | 'unknown' | 'unusable';
}

const COLOR_7D = '#d29922';      // 金黄
const COLOR_WARN = '#f85149';    // 红色警告（≥80%）
const COLOR_CODEX = '#10b981';   // 绿（Codex 主色）

function metricColor(base: string, pct: number): string {
  return pct >= 80 ? COLOR_WARN : base;
}

function fmtResetSeconds(seconds: number | null): string {
  if (!seconds || seconds <= 0) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `↺ ${h}:${String(m).padStart(2, '0')}` : `↺ ${m}m`;
}

export default function AccountUsagePage() {
  const navigate = useNavigate();
  const [codexUsage, setCodexUsage] = useState<Record<string, CodexAccountUsage> | null>(null);
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const fetchUsage = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    try {
      const response = refresh
        ? await fetch('/api/brain/codex-usage/refresh', { method: 'POST' })
        : await fetch('/api/brain/codex-usage');
      if (!response.ok) throw new Error('数据加载失败，请刷新重试');
      const data = await response.json();
      if (!data.ok) throw new Error('数据加载失败，请刷新重试');
      setCodexUsage(data.usage);
      setFetchError(null);
      setLastRefresh(new Date());
    } catch (e: unknown) {
      setCodexUsage(null);
      setFetchError(e instanceof Error ? e.message : '数据加载失败，请刷新重试');
    } finally {
      if (refresh) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchUsage();
    const t = setInterval(fetchUsage, 60000);
    return () => clearInterval(t);
  }, [fetchUsage]);

  return (
    <div style={{
      minHeight: '100%',
      background: 'linear-gradient(135deg, #0d1117 0%, #161b22 100%)',
      color: '#e6edf3',
      padding: '24px',
      fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
    }}>
      {/* 加载错误提示 */}
      {fetchError && (
        <div style={{
          background: '#2d1515', border: '1px solid #da3633', borderRadius: 8,
          color: '#f85149', padding: '10px 16px', marginBottom: 16, fontSize: 13,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        }}>
          <span>⚠ {fetchError}</span>
          <button
            onClick={() => fetchUsage()}
            style={{ background: 'none', border: '1px solid #da363344', borderRadius: 4, color: '#f85149', cursor: 'pointer', fontSize: 12, padding: '3px 8px' }}
          >
            重试
          </button>
        </div>
      )}

      {/* 页头 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button
            onClick={() => navigate('/live-monitor')}
            style={{
              background: 'none',
              border: '1px solid #30363d',
              borderRadius: 6,
              color: '#8b949e',
              cursor: 'pointer',
              fontSize: 13,
              padding: '4px 10px',
            }}
          >
            ← 返回
          </button>
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700, color: '#e6edf3' }}>账号用量</h1>
            {lastRefresh && (
              <div style={{ fontSize: 11, color: '#484f58', marginTop: 2 }}>
                最后刷新：{lastRefresh.toLocaleTimeString('zh-CN')}
              </div>
            )}
          </div>
        </div>
        <button
          onClick={() => fetchUsage(true)}
          disabled={refreshing}
          style={{
            background: refreshing ? '#21262d' : '#1f6feb',
            border: '1px solid #388bfd',
            borderRadius: 6,
            color: refreshing ? '#8b949e' : '#e6edf3',
            cursor: refreshing ? 'not-allowed' : 'pointer',
            fontSize: 13,
            fontWeight: 600,
            padding: '6px 16px',
            transition: 'background 0.15s',
          }}
        >
          {refreshing ? '刷新中…' : '强制刷新'}
        </button>
      </div>

      {/* ── Codex ── */}
      <div style={{ fontSize: 13, fontWeight: 700, color: '#8b949e', marginBottom: 10, marginTop: 32, textTransform: 'uppercase', letterSpacing: 1 }}>
        OpenAI Codex
      </div>

      <div style={{ display: 'flex', gap: 20, marginBottom: 16, fontSize: 11, color: '#8b949e' }}>
        <span style={{ color: COLOR_CODEX }}>● 5h 用量</span>
        <span style={{ color: COLOR_7D }}>● 7d 用量</span>
        <span style={{ color: COLOR_WARN }}>● ≥80% 警告</span>
      </div>

      {codexUsage ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
          {Object.entries(codexUsage).map(([id, u]) => {
            const expired = u.tokenExpired;
            const unknown = u.verdict === 'unknown' || expired;

            return (
              <div
                key={id}
                style={{
                  background: '#161b22',
                  border: `1px solid ${expired ? COLOR_WARN : '#30363d'}`,
                  borderRadius: 10,
                  padding: '14px 16px',
                  opacity: expired ? 0.5 : 1,
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 700, color: expired ? COLOR_WARN : '#8b949e', marginBottom: 12, textTransform: 'uppercase', letterSpacing: 1 }}>
                  {id.replace(/^team/, 'CDX-')}
                  {expired && <span style={{ fontSize: 10, marginLeft: 6 }}>EXPIRED</span>}
                </div>
                {unknown ? <span>用量未知</span> : (
                  <>
                    {u.primaryUsedPct != null && (
                      <MetricRow emoji="🟢" label="5h" pct={u.primaryUsedPct} baseColor={COLOR_CODEX} suffix={fmtResetSeconds(u.primaryResetSeconds)} />
                    )}
                    {u.secondaryUsedPct != null && (
                      <MetricRow emoji="🟡" label="7d" pct={u.secondaryUsedPct} baseColor={COLOR_7D} suffix={fmtResetSeconds(u.secondaryResetSeconds)} />
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      ) : !fetchError && (
        <div style={{ textAlign: 'center', color: '#484f58', padding: '30px 0', fontSize: 13 }}>
          Codex 用量加载中…
        </div>
      )}
    </div>
  );
}

interface MetricRowProps {
  emoji: string;
  label: string;
  pct: number;
  baseColor: string;
  suffix: string;
}

function MetricRow({ emoji, label, pct, baseColor, suffix }: MetricRowProps) {
  const color = metricColor(baseColor, pct);
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontSize: 12 }}>{emoji}</span>
        <span style={{ fontSize: 12, color: '#8b949e', width: 28 }}>{label}:</span>
        <span style={{ fontSize: 14, fontWeight: 700, color }}>{pct}%</span>
      </div>
      {suffix && (
        <span style={{ fontSize: 11, color: pct >= 80 ? COLOR_WARN : '#484f58' }}>
          {suffix}
        </span>
      )}
    </div>
  );
}
