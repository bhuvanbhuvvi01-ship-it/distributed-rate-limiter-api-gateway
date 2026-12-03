import { BrowserRouter, Link, Route, Routes } from 'react-router';
import { Toaster } from 'sonner';
import { AppShell } from './components/shell';
import { AuthProvider } from './lib/auth';
import { ThemeProvider, useResolvedDark } from './lib/theme';
import { AuthPage } from './pages/auth';
import { OverviewPage } from './pages/overview';
import { PlansPage } from './pages/plans';
import { RoutesPage } from './pages/routes';
import { SimulatorPage } from './pages/simulator';
import { TeamPage } from './pages/team';
import { TenantDetailPage } from './pages/tenant-detail';
import { TenantsPage } from './pages/tenants';

function ThemedToaster() {
  const dark = useResolvedDark();
  return <Toaster richColors closeButton position="bottom-right" theme={dark ? 'dark' : 'light'} />;
}

function NotFound() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 text-center">
      <p className="font-mono text-sm text-muted">404</p>
      <h1 className="text-xl font-semibold">Page not found</h1>
      <Link to="/" className="text-sm font-medium text-accent hover:underline">
        Back to live traffic
      </Link>
    </div>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<AuthPage mode="login" />} />
          <Route path="/register" element={<AuthPage mode="register" />} />
          <Route
            element={
              <AuthProvider>
                <AppShell />
              </AuthProvider>
            }
          >
            <Route index element={<OverviewPage />} />
            <Route path="tenants" element={<TenantsPage />} />
            <Route path="tenants/:id" element={<TenantDetailPage />} />
            <Route path="plans" element={<PlansPage />} />
            <Route path="routes" element={<RoutesPage />} />
            <Route path="simulator" element={<SimulatorPage />} />
            <Route path="team" element={<TeamPage />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </BrowserRouter>
      <ThemedToaster />
    </ThemeProvider>
  );
}
