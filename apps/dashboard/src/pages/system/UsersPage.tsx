import { useState, useEffect } from 'react';
import { Search, Plus, UserCheck, UserX, MoreVertical, Mail } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { webbios } from '../../api';
import { Button, Input, PageHeader, Badge, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Modal, FormField, useToast, DropdownMenu, DropdownMenuItem } from '@webbios/ui';
interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  roleId: string;
  roleName?: string;
  status: string;
  lastLoginAt: string;
  createdAt: string;
}



const UsersPage = () => {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [users, setUsers] = useState<User[]>([]);

  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [search, setSearch] = useState('');

  // Modals state
  const [resetPasswordUserId, setResetPasswordUserId] = useState<string | null>(null);

  // For Reset Password
  const [resetPasswordVal, setResetPasswordVal] = useState('');
  const [showSmtpWarning, setShowSmtpWarning] = useState(false);


  const fetchUsers = async () => {
    try {
      const res = await webbios.users.list({ page, limit: 20, search });
      setUsers(res.data);
      setTotal(res.meta.total);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  const fetchDependencies = async () => {
    try {
      await webbios.roles.getRoles();
    } catch (err) {
      console.error(err);
    }
  };

  useEffect(() => {
    fetchUsers();
  }, [page, search]);

  useEffect(() => {
    fetchDependencies();
  }, []);

  const openResetPassword = (u: User) => {
    setResetPasswordUserId(u.id);
    setResetPasswordVal('');
    setShowSmtpWarning(false);
  };



  const handleChangeStatus = async (id: string, newStatus: string) => {
    try {
      await webbios.users.updateStatus(id, newStatus);
      fetchUsers();
      showToast('success', t('common.messages.saveSuccess', 'Changes saved successfully'));
    } catch (err: any) {
      showToast('error', "Failed to update status");
    }
  };

  const handleArchive = async (id: string) => {
    if (!confirm(t('users.modal.confirmArchive', 'Are you sure you want to archive this user?'))) return;
    handleChangeStatus(id, 'archived');
  };

  const handleLock = async (id: string) => {
    if (!confirm(t('users.modal.confirmLock', 'Are you sure you want to lock this user?'))) return;
    handleChangeStatus(id, 'disabled');
  };

  const handleResetPassword = async (sendEmail: boolean) => {
    if (!resetPasswordVal.trim()) {
      showToast('error', "Please enter a password");
      return;
    }
    if (!resetPasswordUserId) return;

    try {
      await webbios.users.resetPassword(resetPasswordUserId, {
        password: resetPasswordVal,
        sendEmail
      });
      showToast('success', "Password updated successfully!");
      setResetPasswordUserId(null);
    } catch (err: any) {
      if (err.message?.includes('SMTP_NOT_CONFIGURED') || err.error === 'SMTP_NOT_CONFIGURED') {
        setShowSmtpWarning(true);
      } else {
        showToast('error', err.message || "Failed to reset password");
      }
    }
  };

  const generatePassword = () => {
    const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()_+";
    let pwd = "";
    for (let i = 0, n = charset.length; i < 12; ++i) {
      pwd += charset.charAt(Math.floor(Math.random() * n));
    }
    setResetPasswordVal(pwd);
  };





  return (
    <div className="space-y-6">
      <PageHeader
        title={t('users.title')}
          guideDocId={t('users.guideDocId')}
        description={t('users.description')}
        actions={
          <Button onClick={() => navigate('/users/create')} className="flex items-center space-x-2">
            <Plus size={16} />
            <span>{t('users.add')}</span>
          </Button>
        }
      />

      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="p-4 border-b border-cf-border dark:border-slate-800 flex flex-wrap items-center justify-between gap-4 bg-gray-50/50 dark:bg-slate-800/50">
          <div className="flex items-center space-x-2 flex-1 max-w-md">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500" size={16} />
              <input
                type="text"
                placeholder={t('users.search')}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-background dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 dark:text-slate-200"
              />
            </div>
          </div>
        </div>

        <div className="overflow-x-auto min-h-[300px]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('users.columns.user')}</TableHead>
                <TableHead>{t('users.columns.role')}</TableHead>
                <TableHead>{t('users.columns.status')}</TableHead>
                <TableHead>{t('users.columns.joined')}</TableHead>
                <TableHead className="text-right">{t('users.columns.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-gray-500 dark:text-slate-400 py-8">
                    {t('common.loading')}
                  </TableCell>
                </TableRow>
              ) : users.map(user => (
                <TableRow key={user.id}>
                  <TableCell>
                    <div className="flex items-center">
                      <div className="h-10 w-10 flex-shrink-0">
                        <div className="h-10 w-10 rounded-full bg-gradient-to-br from-blue-100 to-blue-200 dark:from-blue-900/40 dark:to-blue-800/40 flex items-center justify-center text-blue-700 dark:text-blue-400 font-bold border border-blue-200 dark:border-blue-800/50 uppercase">
                          {(user.firstName?.[0] || user.email[0] || '?')}
                        </div>
                      </div>
                      <div className="ml-4">
                        <div className="text-sm font-medium text-cf-text dark:text-slate-100">{user.firstName} {user.lastName}</div>
                        <div className="text-sm text-gray-500 dark:text-slate-400">{user.email}</div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-purple-700 bg-purple-50 border-purple-100 dark:text-purple-400 dark:bg-purple-900/30 dark:border-purple-800/50">
                      {user.roleName || user.roleId}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    {user.status === 'active' ? (
                      <Badge variant="success">
                        <UserCheck size={12} className="mr-1" /> {t('users.status.active', 'Active')}
                      </Badge>
                    ) : user.status === 'archived' ? (
                      <Badge variant="default">
                        {t('users.status.archived', 'Archived')}
                      </Badge>
                    ) : (
                      <Badge variant="warning">
                        <UserX size={12} className="mr-1" /> {t('users.status.inactive', 'Locked')}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-sm text-gray-500 dark:text-slate-400">
                    {new Date(user.createdAt).toLocaleDateString()}
                  </TableCell>
                  <TableCell className="text-right text-sm font-medium">
                    <DropdownMenu
                      trigger={
                        <button className="text-gray-400 hover:text-cf-text dark:text-slate-500 dark:hover:text-slate-300 transition-colors p-2 rounded-md hover:bg-gray-100 dark:hover:bg-slate-800">
                          <MoreVertical size={18} />
                        </button>
                      }
                    >
                      <DropdownMenuItem onClick={() => navigate(`/users/${user.id}/edit`)}>{t('users.actions.edit', 'Edit')}</DropdownMenuItem>
                      <DropdownMenuItem onClick={() => openResetPassword(user)}>{t('users.actions.resetPassword', 'Reset Password')}</DropdownMenuItem>
                      {user.status === 'active' ? (
                        <DropdownMenuItem onClick={() => handleLock(user.id)} className="text-yellow-600 dark:text-yellow-500">{t('users.actions.lock', 'Lock')}</DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem onClick={() => handleChangeStatus(user.id, 'active')} className="text-green-600 dark:text-green-500">{t('users.actions.unlock', 'Unlock')}</DropdownMenuItem>
                      )}
                      <DropdownMenuItem onClick={() => handleArchive(user.id)} variant="danger">{t('users.actions.archive', 'Archive')}</DropdownMenuItem>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="p-4 border-t border-cf-border dark:border-slate-800 flex items-center justify-between text-sm text-gray-500 dark:text-slate-400 bg-surface dark:bg-slate-900">
          <span>{t('users.pagination.total', 'Total')}: {total}</span>
          <div className="flex space-x-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(p => p - 1)}
              disabled={page === 1}
            >
              {t('common.pagination.prev', 'Prev')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(p => p + 1)}
              disabled={users.length < 20}
            >
              {t('common.pagination.next', 'Next')}
            </Button>
          </div>
        </div>
      </div>

      <Modal
        isOpen={!!resetPasswordUserId}
        onClose={() => setResetPasswordUserId(null)}
        title={t('users.actions.resetPassword', 'Reset Password')}
        footer={
          <div className="flex flex-col space-y-2 w-full">
            <Button
              variant="primary"
              type="button"
              className="w-full flex justify-center items-center gap-2"
              onClick={() => handleResetPassword(true)}
              disabled={!resetPasswordVal}
            >
              <Mail size={16} /> {t('users.modal.sendPassword', 'Send Password via Email')}
            </Button>

            <Button
              variant="ghost"
              type="button"
              className="w-full mt-2"
              onClick={() => handleResetPassword(false)}
              disabled={!resetPasswordVal}
            >
              {t('users.modal.saveWithoutEmail', 'Save without email')}
            </Button>

            <Button
              variant="outline"
              type="button"
              className="w-full mt-2"
              onClick={() => setResetPasswordUserId(null)}
            >
              {t('common.actions.cancel', 'Cancel')}
            </Button>
          </div>
        }
      >
        <div className="space-y-4 pt-2">
          <FormField label={t('users.modal.password', 'New Password')}>
            <div className="flex space-x-2">
              <Input
                type="text"
                value={resetPasswordVal}
                onChange={e => setResetPasswordVal(e.target.value)}
                className="font-mono"
              />
              <Button variant="outline" type="button" onClick={generatePassword} title={t('users.modal.autoGenerate', 'Auto Generate')}>
                {t('common.actions.create', 'Create')}
              </Button>
            </div>
          </FormField>

          {showSmtpWarning && (
            <div className="p-3 bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-400 text-sm rounded border border-red-200 dark:border-red-800/50">
              <p>{t('users.modal.smtpWarning', 'SMTP is not configured in the system.')}</p>
              <a href="/dashboard/system/settings" className="font-semibold underline mt-1 inline-block">
                {t('users.modal.smtpLink', 'Configure Now')}
              </a>
            </div>
          )}
        </div>
      </Modal>
    </div>
  );
};

export default UsersPage;
