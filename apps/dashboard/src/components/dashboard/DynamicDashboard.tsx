// @ts-nocheck
import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { widgetRegistry, defaultLayout } from './WidgetRegistry';
import type { WidgetConfig } from './WidgetRegistry';
import { useAuth } from '../../App';
import { Button } from '@webbios/ui';
import { Settings, Save, X, Plus } from 'lucide-react';

interface DynamicDashboardProps {
  stats: any;
  loading: boolean;
  title?: React.ReactNode;
}

export default function DynamicDashboard({ stats, loading, title }: DynamicDashboardProps) {
  const { t } = useTranslation();
  const { permissions } = useAuth();
  const [layoutConfig, setLayoutConfig] = useState<WidgetConfig[]>([]);
  const [isEditMode, setIsEditMode] = useState(false);
  const [availableWidgets, setAvailableWidgets] = useState<string[]>([]);

  useEffect(() => {
    setLayoutConfig(defaultLayout);
  }, []);

  useEffect(() => {
    const allowed = Object.keys(widgetRegistry).filter(key => {
      const widget = widgetRegistry[key];
      if (!widget.requiredPermissions || widget.requiredPermissions.length === 0) return true;
      if (permissions?.includes('*')) return true;
      return widget.requiredPermissions.every(p => permissions?.includes(p));
    });
    setAvailableWidgets(allowed);
  }, [permissions]);

  const handleSave = () => {
    setIsEditMode(false);
    console.log('Saved layout:', layoutConfig);
  };

  const removeWidget = (i: string) => {
    setLayoutConfig(prev => prev.filter(w => w.i !== i));
  };

  const addWidget = (type: string) => {
    const widgetDef = widgetRegistry[type];
    const newId = `widget_${Date.now()}`;
    const newWidget: WidgetConfig = {
      i: newId,
      x: 0,
      y: Infinity,
      w: widgetDef.defaultWidth,
      h: widgetDef.defaultHeight,
      type: type,
    };
    setLayoutConfig(prev => [...prev, newWidget]);
  };

  if (loading) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[1, 2, 3, 4].map(i => (
          <div key={i} className="h-32 bg-cf-border dark:bg-slate-800 rounded animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="w-full">
      {/* Dashboard Header Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          {title}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {!isEditMode && (
            <div className="flex items-center space-x-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded px-3 py-1.5 shadow-sm text-sm">
              <span className="text-slate-500 dark:text-slate-400">{t('dashboard.timeFilter.label', 'Thời gian:')}</span>
              <select className="bg-transparent font-medium focus:outline-none cursor-pointer">
                <option value="today">{t('dashboard.timeFilter.today', 'Hôm nay')}</option>
                <option value="yesterday">{t('dashboard.timeFilter.yesterday', 'Hôm qua')}</option>
                <option value="last7days">{t('dashboard.timeFilter.last7days', '7 ngày qua')}</option>
                <option value="last30days">{t('dashboard.timeFilter.last30days', '30 ngày qua')}</option>
                <option value="thisMonth">{t('dashboard.timeFilter.thisMonth', 'Tháng này')}</option>
                <option value="lastMonth">{t('dashboard.timeFilter.lastMonth', 'Tháng trước')}</option>
              </select>
            </div>
          )}

          {!isEditMode ? (
            <Button variant="outline" onClick={() => setIsEditMode(true)} className="flex items-center gap-2 bg-white dark:bg-slate-800 shadow-sm hover:bg-slate-50">
              <Settings size={16} />
              <span>{t('dashboard.actions.customize', 'Tuỳ chỉnh Dashboard')}</span>
            </Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button variant="primary" onClick={handleSave} className="flex items-center gap-2 bg-green-600 hover:bg-green-700 text-white border-transparent">
                <Save size={16} />
                <span>{t('dashboard.actions.save', 'Lưu thay đổi')}</span>
              </Button>
              <Button variant="outline" onClick={() => setIsEditMode(false)} className="flex items-center gap-2 bg-white dark:bg-slate-800 shadow-sm hover:bg-slate-50">
                <X size={16} />
                <span>{t('dashboard.actions.cancel', 'Huỷ')}</span>
              </Button>
            </div>
          )}
        </div>
      </div>

      {isEditMode && (
        <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-4 mb-4 flex flex-col sm:flex-row justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold mb-3 flex items-center gap-2 text-blue-800 dark:text-blue-300">
              <Plus size={16} /> {t('dashboard.actions.addWidget', 'Thêm widget')}
            </h3>
            <div className="flex flex-wrap gap-2">
              {availableWidgets.map(type => {
                const def = widgetRegistry[type];
                return (
                  <button
                    key={type}
                    onClick={() => addWidget(type)}
                    className="px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded shadow-sm text-sm hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
                  >
                    {def.name}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex items-start">
             <Button 
               variant="outline" 
               onClick={() => {
                 setLayoutConfig(defaultLayout);
                 setIsEditMode(false);
               }} 
               className="text-red-600 border-red-200 hover:bg-red-50 dark:hover:bg-red-900/30 whitespace-nowrap text-sm"
             >
                {t('dashboard.actions.reset', 'Khôi phục bố cục gốc')}
             </Button>
          </div>
        </div>
      )}

      {/* Card Grid - Pure CSS Grid, fully responsive */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 w-full">
        {layoutConfig.map(widget => {
          const def = widgetRegistry[widget.type];
          if (!def) return null;

          const hasPermission = !def.requiredPermissions || permissions?.includes('*') || def.requiredPermissions.every(p => permissions?.includes(p));

          return (
            <div key={widget.i} className="relative group min-w-0">
              {isEditMode && (
                <div className="absolute top-2 right-2 z-10 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button 
                    onClick={() => removeWidget(widget.i)}
                    className="bg-red-500 text-white p-1 rounded-full shadow hover:bg-red-600"
                    title={t('dashboard.actions.removeWidget', 'Xoá widget')}
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
              <div className={`h-full w-full ${isEditMode ? 'ring-2 ring-transparent group-hover:ring-blue-400 rounded-lg transition-all' : ''}`}>
                {hasPermission ? (
                  <def.component stats={stats} />
                ) : (
                  <div className="h-full w-full bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-500 rounded-lg border border-dashed border-slate-300 dark:border-slate-700">
                    <span className="text-sm flex flex-col items-center gap-2">
                      <X size={20} className="text-red-400" />
                      {t('dashboard.errors.noPermission', 'Không có quyền truy cập')}
                    </span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
