import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {afterEach,it,expect,vi} from 'vitest';
import FleetMonitor from './FleetMonitor';
import InfrastructureMonitor from './InfrastructureMonitor';
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it('Worker展示实测总内存与数据路径磁盘，不以压力推算已用量或补零负载',async()=>{
 vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>({servers:[{
  id:'us-mac-m4',name:'MMV',status:'online',role:'worker',location:'测试',
  cpu:{cores:10,model:null,loadAvg1:null,loadAvg5:null,loadAvg15:null,usagePercent:12},
  memory:{totalGB:16,usedGB:null,usagePercent:25},
  disk:{total:null,used:null,freeBytes:10*1024**3,usagePercent:95,scope:'execution_paths'},
  uptime:null,hostname:null,platform:null,
 }],summary:{total:1,online:1,offline:0},timestamp:Date.now()})}));
 render(<FleetMonitor/>);
 expect(await screen.findByText('总内存 16.0 GB')).toBeInTheDocument();
 expect(screen.getByText('内存压力')).toBeInTheDocument();
 expect(screen.getByText('执行数据路径最小可用 10.0 GiB')).toBeInTheDocument();
 expect(screen.getByText('执行数据路径最高占用')).toBeInTheDocument();
 expect(screen.queryByText(/load /)).toBeNull();
 expect(screen.queryByText(/4GB \/ 16GB/)).toBeNull();
 expect(screen.getByText('磁盘日报缺失')).toBeInTheDocument();
});

const GiB = 1024 ** 3;
const report = {
  status: 'fresh', machineId: 'us-mac-m4', sampledAt: '2026-12-25T00:03:45.000Z',
  totalBytes: 500 * GiB, availableBytes: 75 * GiB, deltaBytes: 12 * GiB,
  alert: true, partial: true, unknownBytes: GiB / 2,
  agents: [{ agent: 'cto', bytes: 11 * GiB }, { agent: 'vp_qa', bytes: 8192 }],
};

function fleet(studioDisk: unknown) {
  return Response.json({ servers: [
    { id: 'us-mac-m4', name: 'Mac Studio', status: 'offline', studioDisk },
    { id: 'other', name: '其他主机', status: 'online', studioDisk: report },
  ] });
}

it('设备看板在离线时保留主机日报，并在刷新后区分陈旧数据和缺失样本', async () => {
  const fetchFleet = vi.fn()
    .mockResolvedValueOnce(fleet(report))
    .mockResolvedValueOnce(fleet({ ...report, status: 'stale', alert: false, partial: false, deltaBytes: null }))
    .mockResolvedValueOnce(fleet({ status: 'missing' }));
  vi.stubGlobal('fetch', fetchFleet);
  render(<InfrastructureMonitor />);
  expect(await screen.findByText('磁盘增长异常')).toBeInTheDocument();
  expect(fetchFleet).toHaveBeenCalledWith('/api/brain/infra-status/servers');
  expect(screen.getByText('2026-12-25 00:03:45 UTC')).toBeInTheDocument();
  expect(screen.getByText('总量 500.0 GiB')).toBeInTheDocument();
  expect(screen.getByText('可用 75.0 GiB')).toBeInTheDocument();
  expect(screen.getByText('+12.0 GiB')).toBeInTheDocument();
  expect(screen.getByText('受管目录占用（按 Brain 责任角色）')).toBeInTheDocument();
  expect(screen.getByText('cto').closest('li')).toHaveTextContent('11.0 GiB');
  expect(screen.getByText('vp_qa').closest('li')).toHaveTextContent('8.0 KiB');
  expect(screen.getByText('未知或共享').closest('li')).toHaveTextContent('512.0 MiB');
  expect(screen.getByText('部分目录扫描失败，将重试')).toBeInTheDocument();

  const refresh = screen.getByRole('button', { name: 'Refresh' });
  fireEvent.click(refresh);
  expect(await screen.findByText('样本已过期')).toBeInTheDocument();
  expect(screen.queryByText('磁盘增长异常')).toBeNull();
  expect(screen.queryByText('部分目录扫描失败，将重试')).toBeNull();
  expect(screen.getByText('暂无对比样本')).toBeInTheDocument();
  fireEvent.click(refresh);
  expect(await screen.findByText('磁盘日报缺失')).toBeInTheDocument();
  expect(screen.queryByText('cto')).toBeNull();
  expect(screen.queryByText('无可确认的责任 Agent')).toBeNull();
});

it('拒绝其他主机的日报，恢复后显示负增量，接口故障时标记旧数据', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(fleet({ ...report, machineId: 'other' }))
    .mockResolvedValueOnce(fleet({ ...report, deltaBytes: -2 * GiB, alert: false }))
    .mockResolvedValueOnce(Response.json({ error: 'failed' }, { status: 503 })));
  render(<FleetMonitor />);
  expect(await screen.findByText('磁盘日报缺失')).toBeInTheDocument();
  const refresh = screen.getByRole('button', { name: 'Refresh' });
  fireEvent.click(refresh);
  expect(await screen.findByText('-2.0 GiB')).toBeInTheDocument();
  fireEvent.click(refresh);
  expect(await screen.findByText('刷新失败，当前显示上次数据')).toBeInTheDocument();
  expect(screen.getByText('-2.0 GiB')).toBeInTheDocument();
});

it('缺少可确认的责任角色时仍展示未知或共享占用', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(fleet({ ...report, agents: [], partial: false })));
  render(<FleetMonitor />);
  expect(await screen.findByText('无可确认的责任 Agent')).toBeInTheDocument();
  expect(screen.getByText('未知或共享').closest('li')).toHaveTextContent('512.0 MiB');
  expect(screen.queryByText('磁盘日报缺失')).toBeNull();
});
