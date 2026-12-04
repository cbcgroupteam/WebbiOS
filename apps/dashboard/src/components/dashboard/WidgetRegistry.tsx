import React from 'react';
import { DollarSign, ShoppingCart, Users, Package } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export interface WidgetConfig {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
  type: string;
}

export interface WidgetDefinition {
  type: string;
  name: string;
  description: string;
  requiredPermissions: string[];
  defaultWidth: number;
  defaultHeight: number;
  component: React.FC<any>;
}

// Dummy stats components for PoC
const RevenueWidget = ({ stats }: any) => {
  const { t } = useTranslation();
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded shadow-sm hover:shadow-md transition-shadow flex flex-col h-full">
      <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between text-sm font-medium text-slate-600 dark:text-slate-400">
        <div className="flex items-center space-x-2">
          <DollarSign size={16} />
          <span>{t('dashboard.revenue', 'Revenue')}</span>
        </div>
        <button className="text-slate-400 hover:text-slate-600">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/></svg>
        </button>
      </div>
      <div className="flex-1 px-5 py-4 flex flex-col justify-center overflow-hidden">
        <div className="text-2xl font-light text-slate-800 dark:text-slate-100 truncate">
          {new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(stats?.totalRevenue || 0)}
        </div>
        <div className="mt-2 text-xs text-slate-500">So với tháng trước: <span className="text-green-600 font-medium">+12.5%</span></div>
      </div>
    </div>
  );
};

const OrdersWidget = ({ stats }: any) => {
  const { t } = useTranslation();
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded shadow-sm hover:shadow-md transition-shadow flex flex-col h-full">
      <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between text-sm font-medium text-slate-600 dark:text-slate-400">
        <div className="flex items-center space-x-2">
          <ShoppingCart size={16} />
          <span>{t('dashboard.orders', 'Orders')}</span>
        </div>
        <button className="text-slate-400 hover:text-slate-600">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/></svg>
        </button>
      </div>
      <div className="flex-1 px-5 py-4 flex flex-col justify-center overflow-hidden">
        <div className="text-2xl font-light text-slate-800 dark:text-slate-100 truncate">
          {new Intl.NumberFormat('vi-VN').format(stats?.totalOrders || 0)}
        </div>
        <div className="mt-2 text-xs text-slate-500">So với tháng trước: <span className="text-green-600 font-medium">+5.2%</span></div>
      </div>
    </div>
  );
};

const CustomersWidget = ({ stats }: any) => {
  const { t } = useTranslation();
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded shadow-sm hover:shadow-md transition-shadow flex flex-col h-full">
      <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between text-sm font-medium text-slate-600 dark:text-slate-400">
        <div className="flex items-center space-x-2">
          <Users size={16} />
          <span>{t('dashboard.customers', 'Customers')}</span>
        </div>
        <button className="text-slate-400 hover:text-slate-600">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/></svg>
        </button>
      </div>
      <div className="flex-1 px-5 py-4 flex flex-col justify-center overflow-hidden">
        <div className="text-2xl font-light text-slate-800 dark:text-slate-100 truncate">
          {new Intl.NumberFormat('vi-VN').format(stats?.totalCustomers || 0)}
        </div>
        <div className="mt-2 text-xs text-slate-500">So với tháng trước: <span className="text-red-500 font-medium">-1.1%</span></div>
      </div>
    </div>
  );
};

const ProductsWidget = ({ stats }: any) => {
  const { t } = useTranslation();
  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded shadow-sm hover:shadow-md transition-shadow flex flex-col h-full">
      <div className="px-5 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between text-sm font-medium text-slate-600 dark:text-slate-400">
        <div className="flex items-center space-x-2">
          <Package size={16} />
          <span>{t('dashboard.products', 'Products')}</span>
        </div>
        <button className="text-slate-400 hover:text-slate-600">
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/></svg>
        </button>
      </div>
      <div className="flex-1 px-5 py-4 flex flex-col justify-center overflow-hidden">
        <div className="text-2xl font-light text-slate-800 dark:text-slate-100 truncate">
          {new Intl.NumberFormat('vi-VN').format(stats?.totalProducts || 0)}
        </div>
        <div className="mt-2 text-xs text-slate-500">Đang hoạt động: <span className="font-medium text-slate-700 dark:text-slate-300">95%</span></div>
      </div>
    </div>
  );
};

export const widgetRegistry: Record<string, WidgetDefinition> = {
  'revenue-card': {
    type: 'revenue-card',
    name: 'Báo cáo doanh thu',
    description: 'Hiển thị tổng doanh thu hệ thống',
    requiredPermissions: [],
    defaultWidth: 3,
    defaultHeight: 1,
    component: RevenueWidget,
  },
  'orders-card': {
    type: 'orders-card',
    name: 'Báo cáo đơn hàng',
    description: 'Hiển thị tổng số đơn hàng',
    requiredPermissions: [],
    defaultWidth: 3,
    defaultHeight: 1,
    component: OrdersWidget,
  },
  'customers-card': {
    type: 'customers-card',
    name: 'Báo cáo khách hàng',
    description: 'Hiển thị tổng số khách hàng',
    requiredPermissions: [],
    defaultWidth: 3,
    defaultHeight: 1,
    component: CustomersWidget,
  },
  'products-card': {
    type: 'products-card',
    name: 'Thống kê sản phẩm',
    description: 'Hiển thị tổng số sản phẩm trong hệ thống',
    requiredPermissions: [],
    defaultWidth: 3,
    defaultHeight: 1,
    component: ProductsWidget,
  },
};

export const defaultLayout: WidgetConfig[] = [
  { i: '1', x: 0, y: 0, w: 3, h: 1, type: 'revenue-card' },
  { i: '2', x: 3, y: 0, w: 3, h: 1, type: 'orders-card' },
  { i: '3', x: 6, y: 0, w: 3, h: 1, type: 'customers-card' },
  { i: '4', x: 9, y: 0, w: 3, h: 1, type: 'products-card' },
];
