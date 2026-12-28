import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ChevronDown, ChevronRight, Download, RefreshCw, ScrollText } from 'lucide-react';
import { Button, PageHeader, SearchInput, Select, uiIconProps } from '@webbios/ui';
import { webbios } from '../../api';

interface AuditLogEntry {
  id: string;
  userId?: string | null;
  userEmail?: string | null;
  userFirstName?: string | null;
  userLastName?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  resourceTitle?: string | null;
  changes?: string | null;
  route?: string | null;
  method?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: string;
}

function buildPlainSentence(entry: AuditLogEntry, isVi: boolean): string {
  const actorName = [entry.userFirstName, entry.userLastName].filter(Boolean).join(' ').trim();
  const actor = actorName || entry.userEmail || (isVi ? 'Hệ thống' : 'System');
  const target = entry.resourceTitle || entry.resourceId || entry.resourceType;
  const actionMapVi: Record<string, string> = {
    create: 'đã tạo',
    update: 'đã cập nhật',
    delete: 'đã xóa',
    revoke: 'đã thu hồi',
    update_status: 'đã đổi trạng thái của',
    reset_password: 'đã đặt lại mật khẩu cho',
  };
  const actionMapEn: Record<string, string> = {
    create: 'created',
    update: 'updated',
    delete: 'deleted',
    revoke: 'revoked',
    update_status: 'changed status of',
    reset_password: 'reset password for',
  };
  const verb = isVi
    ? actionMapVi[entry.action] || `đã thực hiện "${entry.action}" trên`
    : actionMapEn[entry.action] || `performed "${entry.action}" on`;
  return `${actor} ${verb} ${target}`;
}

export default function AuditLogsPage() {
  const { i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');

  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [timeFilter, setTimeFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const limit = 20;

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({
        page: String(page),
        limit: String(limit),
        timeFilter,
      });
      if (search.trim()) qs.set('search', search.trim());
      const res = (await webbios.client.get(`/audit-logs?${qs.toString()}`)) as {
        data?: AuditLogEntry[];
        meta?: { total?: number };
        error?: string;
      };
      if (Array.isArray(res?.data)) {
        setLogs(res.data);
        setTotal(Number(res.meta?.total ?? res.data.length));
      } else {
        setError(res?.error || (isVi ? 'Không thể tải nhật ký hoạt động.' : 'Could not load audit log.'));
      }
    } catch (err: any) {
      setError(err?.message || (isVi ? 'Không thể tải nhật ký hoạt động.' : 'Could not load audit log.'));
    } finally {
      setLoading(false);
    }
  }, [isVi, page, search, timeFilter]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const handleExportCsv = () => {
    const header = ['Time', 'Actor', 'Action', 'ResourceType', 'Resource', 'Method', 'Route', 'IP'];
    const rows = logs.map((l) => [
      l.createdAt,
      l.userEmail || l.userId || 'system',
      l.action,
      l.resourceType,
      l.resourceTitle || l.resourceId || '',
      l.method || '',
      l.route || '',
      l.ipAddress || '',
    ]);
    const csv = [header, ...rows]
      .map((r) => r.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `webbios-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const totalPages = Math.max(1, Math.ceil(total / limit));

  return (
    <div className="space-y-5 max-w-5xl" data-testid="audit-logs-page">
      <PageHeader
        title={isVi ? 'Nhật ký hoạt động' : 'Audit log'}
        description={
          isVi
            ? `Theo dõi các thay đổi quan trọng trong hệ thống (${total} bản ghi).`
            : `Track important administrative actions (${total} entries).`
        }
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void loadLogs()} disabled={loading}>
              <RefreshCw {...uiIconProps('small')} className={loading ? 'animate-spin' : ''} />
              <span>{isVi ? 'Làm mới' : 'Refresh'}</span>
            </Button>
            <Button variant="secondary" onClick={handleExportCsv} disabled={logs.length === 0}>
              <Download {...uiIconProps('small')} />
              <span>{isVi ? 'Xuất CSV' : 'Export CSV'}</span>
            </Button>
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex-1 min-w-[200px]">
          <SearchInput
            value={search}
            onChange={(e) => {
              setPage(1);
              setSearch(e.target.value);
            }}
            placeholder={isVi ? 'Tìm theo hành động, đối tượng hoặc email…' : 'Search action, target, or email…'}
          />
        </div>
        <div className="w-[180px]">
          <Select
            value={timeFilter}
            onValueChange={(v) => {
              setPage(1);
              setTimeFilter(v);
            }}
            options={[
              { value: 'all', label: isVi ? 'Mọi thời gian' : 'All time' },
              { value: 'today', label: isVi ? 'Hôm nay' : 'Today' },
              { value: 'last7Days', label: isVi ? '7 ngày qua' : 'Last 7 days' },
              { value: 'last30Days', label: isVi ? '30 ngày qua' : 'Last 30 days' },
              { value: 'thisYear', label: isVi ? 'Năm nay' : 'This year' },
            ]}
          />
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-[12px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-4 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-[14px] text-[var(--ws-danger)]">
            <AlertTriangle {...uiIconProps('small')} className="mt-0.5 flex-none" />
            <span>{error}</span>
          </div>
          <Button variant="secondary" onClick={() => void loadLogs()}>
            {isVi ? 'Thử lại' : 'Retry'}
          </Button>
        </div>
      ) : loading ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-3" aria-busy="true">
          <div className="h-4 w-56 rounded bg-[var(--ws-fill)] animate-pulse" />
          <div className="h-4 w-72 rounded bg-[var(--ws-fill)] animate-pulse" />
        </div>
      ) : logs.length === 0 ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-8 text-center text-[14px] text-[var(--ws-muted)]">
          <ScrollText {...uiIconProps('tile')} className="mx-auto mb-2 opacity-60" />
          {isVi ? 'Không có bản ghi nào phù hợp.' : 'No matching audit entries.'}
        </div>
      ) : (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
          {logs.map((entry) => {
            const expanded = Boolean(expandedIds[entry.id]);
            return (
              <div key={entry.id} className="p-3.5 space-y-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[14px] text-[var(--ws-ink)]">{buildPlainSentence(entry, isVi)}</div>
                    <div className="text-[12.5px] text-[var(--ws-muted)] mt-0.5">
                      {new Date(entry.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setExpandedIds((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                  >
                    {expanded ? <ChevronDown {...uiIconProps('small')} /> : <ChevronRight {...uiIconProps('small')} />}
                    <span>{isVi ? 'Chi tiết kỹ thuật' : 'Technical details'}</span>
                  </Button>
                </div>
                {expanded && (
                  <pre className="rounded-[8px] bg-[var(--ws-fill)] p-3 text-[12px] text-[var(--ws-muted)] overflow-x-auto">
                    {JSON.stringify(
                      {
                        action: entry.action,
                        resourceType: entry.resourceType,
                        resourceId: entry.resourceId,
                        method: entry.method,
                        route: entry.route,
                        ipAddress: entry.ipAddress,
                        changes: entry.changes ? (() => { try { return JSON.parse(entry.changes); } catch { return entry.changes; } })() : undefined,
                      },
                      null,
                      2
                    )}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-[13px] text-[var(--ws-muted)]">
          <span>
            {isVi ? `Trang ${page} / ${totalPages}` : `Page ${page} of ${totalPages}`}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              {isVi ? 'Trước' : 'Previous'}
            </Button>
            <Button variant="secondary" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>
              {isVi ? 'Sau' : 'Next'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
