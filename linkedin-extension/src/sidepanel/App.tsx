import { HelperPage } from "./pages/HelperPage";
import { ReloadNeeded, staleVersion } from "./components/ReloadNeeded";
import { LoginPage } from "./pages/LoginPage";
import { backendClient, useBackendStatus } from "./services/backendClient";

export function App() {
  const stale = staleVersion();
  return stale ? <ReloadNeeded loaded={stale} /> : <Panel />;
}

function Panel() {
  const { status, setStatus, refresh } = useBackendStatus();

  if (!status) return <div className="loading">Loading…</div>;

  if (!status.loggedIn) return <LoginPage status={status} onLoggedIn={setStatus} onRetry={refresh} />;

  async function logout() {
    const res = await backendClient.logout();
    if (res.ok) setStatus(res.data);
  }

  return <HelperPage backendStatus={status} onLogout={logout} onRetry={refresh} />;
}
