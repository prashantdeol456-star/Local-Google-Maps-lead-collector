import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { canOpen, Layout } from "./components/Layout";
import { EmptyState, ErrorBox, Spinner } from "./components/ui";
import { api, ApiError } from "./lib/api";
import { useLiveUpdates } from "./lib/live";
import { Link, matchPath, navigate, usePath } from "./lib/router";
import type { Admin } from "./lib/types";
import { CollectionDetailPage, CollectionsPage } from "./pages/CollectionsPage";
import { DashboardPage } from "./pages/DashboardPage";
import { CampaignDetailPage, EmailCampaignsPage, NewCampaignPage } from "./pages/EmailPage";
import { TemplatesPage } from "./pages/TemplatesPage";
import { NewWhatsAppCampaignPage, WhatsAppCampaignDetailPage, WhatsAppCampaignsPage } from "./pages/WhatsAppPage";
import { WhatsAppTemplatesPage } from "./pages/WhatsAppTemplatesPage";
import { OptOutsPage } from "./pages/OptOutsPage";
import { IntegrationsPage } from "./pages/IntegrationsPage";
import { LeadDetailPage } from "./pages/LeadDetailPage";
import { LinkedInCompanyPage } from "./pages/LinkedInCompanyPage";
import { LeadsPage } from "./pages/LeadsPage";
import { LinkedInLeadDetailPage, LinkedInLeadsPage } from "./pages/LinkedInPage";
import { LoginPage } from "./pages/LoginPage";
import { ContactsPage } from "./pages/ContactsPage";
import { SocialAccountsPage } from "./pages/SocialAccountsPage";
import { InboxPage } from "./pages/InboxPage";
import { SocialLeadsPage } from "./pages/SocialLeadsPage";
import { EngagementPage } from "./pages/EngagementPage";
import { MessagesPage } from "./pages/MessagesPage";
import { EmailFinderPage } from "./pages/EmailFinderPage";
import { JustdialLeadsPage } from "./pages/JustdialLeadsPage";
import { WhatsAppChatPage } from "./pages/WhatsAppChatPage";
import { CampaignLogsPage } from "./pages/CampaignLogsPage";
import { LinkedInCampaignDetailPage, LinkedInCampaignsPage, NewLinkedInCampaignPage } from "./pages/LinkedInOutreachPage";
import { SettingsPage } from "./pages/SettingsPage";
import { ExtensionsPage } from "./pages/ExtensionsPage";
import { UsersPage } from "./pages/UsersPage";
import { SenderPage } from "./pages/SenderPage";
import { BillingPage } from "./pages/BillingPage";
import { PaymentsPage } from "./pages/PaymentsPage";
import { LinkedInPostsPage } from "./pages/LinkedInPostsPage";
import { PlatformIntegrationsPage } from "./pages/PlatformIntegrationsPage";
import { QuickSendPage } from "./pages/QuickSendPage";
import { ContactLeadsPage, WebsitePage } from "./pages/WebsitePage";
import { GuidePage } from "./pages/GuidePage";

function Routes({ admin }: { admin: Admin }) {
  const path = usePath();
  let params: Record<string, string> | null;
  if (!canOpen(admin, path)) {
    return <EmptyState title="Not available for your account">Ask the administrator if you need this part.</EmptyState>;
  }
  if (path === "/") return <DashboardPage />;
  if (path === "/leads") return <LeadsPage />;
  if ((params = matchPath("/leads/:id", path))) return <LeadDetailPage key={params.id} id={params.id!} />;
  if (path === "/linkedin") return <LinkedInLeadsPage />;
  if ((params = matchPath("/linkedin/:id", path))) return <LinkedInLeadDetailPage key={params.id} id={params.id!} />;
  if (path === "/contacts") return <ContactsPage />;
  if (path === "/linkedin-outreach") return <LinkedInCampaignsPage />;
  if (path === "/linkedin-outreach/new") return <NewLinkedInCampaignPage />;
  if ((params = matchPath("/linkedin-outreach/:id", path))) return <LinkedInCampaignDetailPage key={params.id} id={params.id!} />;
  if (path === "/instagram-outreach") return <LinkedInCampaignsPage key="ig" platform="instagram" />;
  if (path === "/instagram-outreach/new") return <NewLinkedInCampaignPage key="ig-new" platform="instagram" />;
  if ((params = matchPath("/instagram-outreach/:id", path))) return <LinkedInCampaignDetailPage key={params.id} id={params.id!} platform="instagram" />;
  if (path === "/social-leads") return <SocialLeadsPage />;
  if (path === "/justdial") return <JustdialLeadsPage />;
  if (path === "/grotal")
    return <LeadsPage key="grotal" source="grotal" title="Grotal Leads" emptyHint="Choose Grotal in the Maps Data Collector extension (Collect from: Grotal), type a keyword and a city, and press START." />;
  if (path === "/sulekha")
    return <LeadsPage key="sulekha" source="sulekha" title="Sulekha Leads" emptyHint="Choose Sulekha in the Maps Data Collector extension (Collect from: Sulekha), type the service and a city, and press START." />;
  if (path === "/whatsapp-chat") return <WhatsAppChatPage />;
  if (path === "/campaign-logs") return <CampaignLogsPage />;
  if (path === "/social") return <SocialAccountsPage />;
  if (path === "/inbox") return <InboxPage />;
  if (path === "/messages") return <MessagesPage />;
  if (path === "/email-finder") return <EmailFinderPage />;
  if (path === "/linkedin-posts") return <LinkedInPostsPage />;
  if (path === "/linkedin-page") return <LinkedInCompanyPage />;
  if (path === "/engagement") return <EngagementPage />;
  if (path === "/collections") return <CollectionsPage />;
  if ((params = matchPath("/collections/:id", path))) return <CollectionDetailPage key={params.id} id={params.id!} />;
  if (path === "/email") return <EmailCampaignsPage />;
  if (path === "/email/new") return <NewCampaignPage />;
  if ((params = matchPath("/email/:id", path))) return <CampaignDetailPage key={params.id} id={params.id!} />;
  if (path === "/whatsapp") return <WhatsAppCampaignsPage />;
  if (path === "/whatsapp/new") return <NewWhatsAppCampaignPage />;
  if (path === "/whatsapp/templates") return <WhatsAppTemplatesPage />;
  if ((params = matchPath("/whatsapp/:id", path))) return <WhatsAppCampaignDetailPage key={params.id} id={params.id!} />;
  if (path === "/templates") return <TemplatesPage />;
  if (path === "/quick-send") return <QuickSendPage />;
  if (path === "/billing") return <BillingPage />;
  if (path === "/payments") return <PaymentsPage />;
  if (path === "/platform") return <PlatformIntegrationsPage />;
  if (path === "/opt-outs") return <OptOutsPage />;
  if (path === "/integrations") return <IntegrationsPage />;
  if (path === "/extensions") return <ExtensionsPage />;
  if (path === "/users") return <UsersPage admin={admin} />;
  if (path === "/sender") return <SenderPage />;
  if (path === "/website") return <WebsitePage />;
  if (path === "/contact-leads") return <ContactLeadsPage />;
  if (path === "/guide") return <GuidePage />;
  if (path === "/settings") return <SettingsPage admin={admin} />;
  return (
    <EmptyState title="Page not found">
      <Link to="/" className="text-brand-600 hover:underline">
        Go to the dashboard
      </Link>
    </EmptyState>
  );
}

export function App() {
  const client = useQueryClient();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      try {
        return (await api<{ admin: Admin }>("/auth/me")).admin;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null; // not logged in
        throw err;
      }
    },
    retry: false,
  });
  const live = useLiveUpdates(!!me.data);

  const logout = useMutation({
    mutationFn: () => api("/auth/logout", { method: "POST" }),
    onSettled: () => {
      client.clear();
      client.setQueryData(["me"], null);
    },
  });

  if (me.isPending) return <Spinner />;
  if (me.error) {
    return (
      <div className="mx-auto max-w-md p-6">
        <ErrorBox error={me.error} />
        <button className="btn mt-4" onClick={() => me.refetch()}>
          Try again
        </button>
      </div>
    );
  }
  if (!me.data) {
    return (
      <LoginPage
        onLogin={async (email, password) => {
          const { admin } = await api<{ admin: Admin }>("/auth/login", { method: "POST", body: { email, password } });
          if (window.location.pathname.endsWith("/register")) navigate("/", { replace: true });
          client.setQueryData(["me"], admin);
        }}
      />
    );
  }

  return (
    <Layout admin={me.data} live={live} onLogout={() => logout.mutate()}>
      <Routes admin={me.data} />
    </Layout>
  );
}
