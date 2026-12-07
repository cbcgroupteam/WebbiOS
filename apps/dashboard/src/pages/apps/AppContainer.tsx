import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';
import RemoteAppLoader from '../../components/RemoteAppLoader';
import { RemoteErrorBoundary } from '../../components/RemoteErrorBoundary';
import { isActiveAppStatus } from '../../utils/security';

export default function AppContainer() {
  const { t } = useTranslation();
  const params = useParams<{ appSlug: string; '*': string }>();
  const appSlug = params.appSlug;
  const subPath = params['*'] || '';
  const [appInfo, setAppInfo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;

    // Immediately clear previous app state on navigation to prevent cross-app stale renders
    setAppInfo(null);
    setError(null);
    setLoading(true);

    async function fetchApp() {
      if (!appSlug) {
        if (generation === generationRef.current) {
          setError(t('apps.container.notFound', 'App not found or not installed.'));
          setLoading(false);
        }
        return;
      }

      try {
        const res = await webbios.client.get('/apps', { signal: controller.signal });
        if (generation !== generationRef.current || controller.signal.aborted) return;

        const apps = Array.isArray(res?.data) ? res.data : [];
        const app = apps.find((a: any) => a.slug === appSlug);

        if (!app) {
          setError(t('apps.container.notFound', 'App not found or not installed.'));
          return;
        }

        // Authoritative active/running state check (fail closed for stopped/inactive/uninstalled apps)
        if (!isActiveAppStatus(app.status)) {
          setError(
            t(
              'apps.container.inactive',
              'Application is currently stopped or inactive and cannot be loaded.'
            )
          );
          return;
        }

        setAppInfo(app);
      } catch (err: any) {
        if (generation !== generationRef.current || controller.signal.aborted) return;
        setError(err?.message || t('apps.container.errorFetching', 'Error fetching app info'));
      } finally {
        if (generation === generationRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void fetchApp();

    return () => {
      generationRef.current += 1;
      controller.abort();
    };
  }, [appSlug, t]);

  if (loading) {
    return <div className="p-6 text-gray-500">{t('apps.container.checking', 'Checking app...')}</div>;
  }

  if (error || !appInfo) {
    return (
      <div className="p-6 text-red-600" role="alert">
        {error || t('apps.container.notFound', 'App not found or not installed.')}
      </div>
    );
  }

  if (!appInfo.workerUrl) {
    return (
      <div className="p-6 text-red-600" role="alert">
        {t('apps.container.noWorkerUrl', 'App has no URL (workerUrl) provided. Please reconfigure.')}
      </div>
    );
  }

  // Determine module to load based on subPath
  const getModuleName = (slug: string, path: string): string => {
    const route = path.split('/')[0];
    if (slug === 'crm') {
      if (path === 'orders/new') return './CreateOrderPage';
      if (path.startsWith('orders/') && path !== 'orders') return './OrderDetailPage';
      if (route === 'settings') return './CRMSettingsPage';
      if (route === 'customers') return './CustomersPage';
      if (route === 'reports') return './ReportsPage';
      if (route === 'products') return './ProductsPage';
      if (route === 'attributes') return './AttributesPage';
      if (path === 'product-types/new' || (path.startsWith('product-types/') && path !== 'product-types')) {
        return './CreateProductTypePage';
      }
      if (route === 'product-types') return './ProductTypesPage';
      if (path === 'collections/new' || (path.startsWith('collections/') && path !== 'collections')) {
        return './CreateCollectionPage';
      }
      if (route === 'collections') return './CollectionsPage';
      if (path === 'shops/new' || (path.startsWith('shops/') && path !== 'shops')) return './CreateShopPage';
      if (route === 'shops') return './ShopsPage';
      if (route === 'order-sources' || route === 'order_sources') return './OrderSourcesPage';
      if (route === 'inventory') return './InventoryPage';
      if (route === 'purchase_orders') return './PurchaseOrdersPage';
      if (route === 'suppliers') return './SuppliersPage';
      if (route === 'vendors') return './VendorsPage';
      return './OrdersPage';
    }
    if (slug === 'theme-manager') {
      if (route === 'ThemeBuilderPage') return './ThemeBuilderPage';
      return './ThemesPage';
    }
    return './App';
  };

  const moduleName = getModuleName(appSlug || '', subPath);

  return (
    <div className="h-full w-full">
      <RemoteErrorBoundary appSlug={appInfo.slug} resetKey={`${appInfo.slug}-${moduleName}`}>
        <RemoteAppLoader
          key={`${appInfo.slug}-${moduleName}`}
          appSlug={appInfo.slug}
          workerUrl={appInfo.workerUrl}
          moduleName={moduleName}
          appStatus={appInfo.status}
          releaseMetadata={appInfo.releaseMetadata ?? null}
          instanceId={appInfo.instanceId}
        />
      </RemoteErrorBoundary>
    </div>
  );
}
