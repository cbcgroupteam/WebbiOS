import { useState, useEffect } from 'react';

const CHECK_INTERVAL = 30 * 60 * 1000; // 30 minutes
const CACHE_KEY = 'webbios_update_status';

export function useUpdateChecker(forceRefresh = false) {
  const [hasUpdate, setHasUpdate] = useState(false);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [releaseNotes, setReleaseNotes] = useState<string>('');
  const [loadingCheck, setLoadingCheck] = useState(false);

  const checkUpdate = async (overrideForce = false) => {
    setLoadingCheck(true);
    try {
      const currentVersion = import.meta.env.VITE_APP_VERSION || '1.0.0';

      const shouldForce = forceRefresh || overrideForce;
      if (!shouldForce) {
        const cached = localStorage.getItem(CACHE_KEY);
        if (cached) {
          const parsed = JSON.parse(cached);
          if (Date.now() - parsed.timestamp < CHECK_INTERVAL) {
            setHasUpdate(parsed.hasUpdate);
            setLatestVersion(parsed.latestVersion);
            setReleaseNotes(parsed.releaseNotes || '');
            setLoadingCheck(false);
            return;
          }
        }
      }

      const platformUrl = import.meta.env.VITE_PLATFORM_API_URL || 'https://platform.webbios.dev/api';
      const response = await fetch(`${platformUrl}/v1/versions/latest?current_version=${currentVersion}&t=${Date.now()}`, {
        cache: 'no-store'
      });
      
      if (response.ok) {
        const data = await response.json();
        setHasUpdate(data.hasUpdate);
        setLatestVersion(data.latestVersion);
        setReleaseNotes(data.releaseNotes || '');

        localStorage.setItem(CACHE_KEY, JSON.stringify({
          hasUpdate: data.hasUpdate,
          latestVersion: data.latestVersion,
          releaseNotes: data.releaseNotes || '',
          timestamp: Date.now()
        }));
      }
    } catch (error) {
      console.error('Failed to check for updates:', error);
    } finally {
      setLoadingCheck(false);
    }
  };

  useEffect(() => {
    checkUpdate();
  }, [forceRefresh]);

  return { hasUpdate, latestVersion, releaseNotes, loadingCheck, checkUpdate };
}
