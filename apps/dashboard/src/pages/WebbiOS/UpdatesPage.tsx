import { Navigate, useLocation } from 'react-router-dom';

/**
 * Legacy `/webbios/updates` entry point preserved as a query-preserving redirect
 * into the unified Settings Updates section (`/settings/updates`).
 */
export const UpdatesPage = () => {
  const location = useLocation();
  return <Navigate to={`/settings/updates${location.search}${location.hash}`} replace />;
};
