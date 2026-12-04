import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Plus, Pencil, Trash2 } from 'lucide-react';
import { Button, PageHeader, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Badge } from '@webbios/ui';
import { webbios } from '../../api';

interface Role {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isSystem: boolean;
  createdAt: string;
}

export default function RolesPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [roles, setRoles] = useState<Role[]>([]);
  const [loading, setLoading] = useState(true);
  
  const fetchData = async () => {
    try {
      setLoading(true);
      const rolesRes = await webbios.roles.getRoles();
      setRoles(rolesRes.data);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const handleDelete = async (role: Role) => {
    if (role.isSystem) {
      alert("Cannot delete system roles.");
      return;
    }
    if (!confirm(t('system.roles.confirmDelete', 'Are you sure you want to delete this role?'))) return;
    try {
      await webbios.roles.deleteRole(role.id);
      fetchData();
    } catch (err: any) {
      alert(err.message || t('system.roles.errorDeleting'));
    }
  };

  return (
    <div className="space-y-6 font-sans">
      <PageHeader
        title={t('system.roles.title')}
          guideDocId={t('system.rolesGuideDocId')}
        description={t('system.roles.description')}
        actions={
          <Button onClick={() => navigate('/system/roles/create')} className="flex items-center gap-2">
            <Plus size={16} /> {t('system.roles.addRole')}
          </Button>
        }
      />

      <div className="bg-surface dark:bg-slate-900 shadow-sm rounded-lg overflow-hidden border border-cf-border dark:border-slate-800">
        <div className="overflow-x-auto min-h-[300px]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('system.roles.columns.name')}</TableHead>
                <TableHead>{t('system.roles.columns.slug')}</TableHead>
                <TableHead>{t('system.roles.columns.system')}</TableHead>
                <TableHead className="text-right">{t('system.roles.columns.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-sm text-gray-500 dark:text-slate-400 py-8">
                    {t('system.menus.loading', 'Loading...')}
                  </TableCell>
                </TableRow>
              ) : roles.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <div className="font-semibold text-gray-900 dark:text-slate-100">{r.name}</div>
                    <div className="text-xs text-gray-500 dark:text-slate-400">{r.description}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-blue-700 bg-blue-50 border-blue-200 dark:text-blue-400 dark:bg-blue-900/30 dark:border-blue-800/50">
                      {r.slug}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {r.isSystem && (
                      <Badge variant="default" className="bg-red-50 text-red-700 border border-red-200 dark:bg-red-900/30 dark:text-red-400 dark:border-red-800/50">
                        System
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-right space-x-2">
                    <button onClick={() => navigate(`/system/roles/${r.id}`)} className="text-blue-600 hover:text-blue-900 dark:text-blue-400 dark:hover:text-blue-300 p-2 rounded hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors">
                      <Pencil size={16} />
                    </button>
                    {!r.isSystem && (
                      <button onClick={() => handleDelete(r)} className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 p-2 rounded hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors">
                        <Trash2 size={16} />
                      </button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>
    </div>
  );
}
