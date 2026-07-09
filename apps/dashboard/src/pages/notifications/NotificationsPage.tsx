import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, Check, ExternalLink } from 'lucide-react';
import { useAuth } from '../../App';
import { webbios } from '../../api';

export const NotificationsPage = () => {
  const { t } = useTranslation();
  const { user } = useAuth();
  
  const [activeTab, setActiveTab] = useState<'system' | 'internal'>('system');
  const [sysNotifs, setSysNotifs] = useState<any[]>([]);
  const [intNotifs, setIntNotifs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchNotifs = async () => {
      setLoading(true);
      try {
        const [sysRes, intRes] = await Promise.all([
          webbios.notifications.getSystem(),
          webbios.notifications.getInternal()
        ]);
        setSysNotifs(sysRes.data || []);
        setIntNotifs(intRes.data || []);
      } catch (error) {
        console.error('Failed to load notifications:', error);
      } finally {
        setLoading(false);
      }
    };
    if (user) {
      fetchNotifs();
    }
  }, [user]);

  const handleMarkAsRead = async (id: string, type: 'system' | 'internal') => {
    if (type === 'internal') {
      try {
        await webbios.notifications.markAsRead(id);
        setIntNotifs(prev => prev.map(n => n.id === id ? { ...n, isRead: true } : n));
      } catch (error) {
        console.error('Failed to mark as read:', error);
      }
    } else {
      // System notifications might have a different logic if tracked per user.
      // For now, we can just mark it read locally since it's mock.
      setSysNotifs(prev => prev.map(n => n.id === id ? { ...n, isRead: true } : n));
    }
  };

  const currentNotifs = activeTab === 'system' ? sysNotifs : intNotifs;

  return (
    <div className="max-w-4xl mx-auto py-6">
      <div className="mb-8">
        <h1 className="text-2xl font-semibold text-cf-text flex items-center space-x-2 dark:text-slate-200">
          <Bell className="w-6 h-6 text-cf-gray-text" />
          <span>{t('notifications.title')}</span>
        </h1>
      </div>

      <div className="bg-surface border border-cf-border rounded-lg shadow-sm overflow-hidden dark:bg-slate-900 dark:border-slate-800">
        <div className="flex border-b border-cf-border bg-gray-50/50 dark:bg-slate-800/50 dark:border-slate-800">
          <button
            onClick={() => setActiveTab('system')}
            className={`flex-1 py-4 text-sm font-medium transition-colors ${
              activeTab === 'system' 
                ? 'text-blue-600 border-b-2 border-blue-600 bg-white dark:bg-slate-900' 
                : 'text-cf-gray-text hover:bg-gray-100 dark:hover:bg-slate-800'
            }`}
          >
            {t('notifications.tabs.system')} ({sysNotifs.filter(n => !n.isRead).length})
          </button>
          <button
            onClick={() => setActiveTab('internal')}
            className={`flex-1 py-4 text-sm font-medium transition-colors ${
              activeTab === 'internal' 
                ? 'text-blue-600 border-b-2 border-blue-600 bg-white dark:bg-slate-900' 
                : 'text-cf-gray-text hover:bg-gray-100 dark:hover:bg-slate-800'
            }`}
          >
            {t('notifications.tabs.internal')} ({intNotifs.filter(n => !n.isRead).length})
          </button>
        </div>

        <div className="p-0">
          {loading ? (
            <div className="flex justify-center items-center py-12">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
            </div>
          ) : currentNotifs.length === 0 ? (
            <div className="text-center py-16 text-cf-gray-text">
              <Bell className="w-12 h-12 mx-auto mb-4 text-gray-300 dark:text-gray-600" />
              <p className="text-lg font-medium">{t('notifications.empty')}</p>
            </div>
          ) : (
            <div className="divide-y divide-cf-border dark:divide-slate-800">
              {currentNotifs.map(n => (
                <div 
                  key={n.id} 
                  className={`p-5 flex items-start space-x-4 transition-colors ${
                    !n.isRead ? 'bg-blue-50/30 dark:bg-blue-900/10' : 'hover:bg-gray-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex-shrink-0 mt-1">
                    {!n.isRead ? (
                      <div className="w-2.5 h-2.5 bg-blue-500 rounded-full"></div>
                    ) : (
                      <div className="w-2.5 h-2.5 bg-gray-300 dark:bg-gray-600 rounded-full"></div>
                    )}
                  </div>
                  
                  <div className="flex-1 min-w-0">
                    <div className="flex justify-between items-start">
                      <h3 className={`text-base pr-4 leading-tight ${!n.isRead ? 'font-semibold text-cf-text dark:text-slate-200' : 'font-medium text-gray-700 dark:text-gray-300'}`}>
                        {n.title}
                      </h3>
                      <div className="flex space-x-2 flex-shrink-0">
                        {!n.isRead && (
                          <button 
                            onClick={() => handleMarkAsRead(n.id, activeTab)}
                            className="p-1.5 text-gray-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-md transition-colors"
                            title={t('notifications.markAsRead')}
                          >
                            <Check size={16} />
                          </button>
                        )}
                        {n.link && (
                          <a 
                            href={n.link}
                            target={n.link.startsWith('http') ? '_blank' : '_self'}
                            rel="noreferrer"
                            className="p-1.5 text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-700 rounded-md transition-colors"
                          >
                            <ExternalLink size={16} />
                          </a>
                        )}
                      </div>
                    </div>
                    
                    <div className="mt-1 text-sm text-cf-gray-text leading-relaxed">
                      {n.content}
                    </div>
                    
                    <div className="mt-3 text-xs text-gray-400 font-medium">
                      {new Date(n.createdAt).toLocaleString()}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
