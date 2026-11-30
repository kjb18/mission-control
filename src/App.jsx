import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider, useAuth } from "./lib/AuthContext";
import { CheckInProvider } from "./lib/CheckInContext";
import LoginScreen from "./components/LoginScreen";
import Layout from "./components/Layout";
import Home from "./pages/Home";
import Intake from "./pages/Intake";
import Sourcing from "./pages/Sourcing";
import QuoteBuilder from "./pages/QuoteBuilder";
import Pipeline from "./pages/Pipeline";
import Ledger from "./pages/Ledger";
import Crosshairs from "./pages/Crosshairs";
import Wins from "./pages/Wins";
import Okrs from "./pages/Okrs";
import Planning from "./pages/Planning";
import ProjectDetail from "./pages/ProjectDetail";
import DealDetail from "./pages/DealDetail";
import Brewing from "./pages/Brewing";
import LearningHub from "./pages/LearningHub";
import Companies from "./pages/Companies";
import People from "./pages/People";
import Logistics from "./pages/Logistics";
import Triage from "./pages/Triage";
import Seo from "./pages/Seo";
import Content from "./pages/Content";
import Settings from "./pages/Settings";
import OAuthConsent from "./pages/OAuthConsent";
import Agents from "./pages/Agents";

function AppRoutes() {
  const { session, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-base-950">
        <div className="w-8 h-8 border-2 border-line border-t-accent rounded-full animate-spin" />
      </div>
    );
  }

  if (!session) {
    return <LoginScreen />;
  }

  return (
    <CheckInProvider>
      <Routes>
        {/* Home is a fully self-contained page (its own sidebar/topbar) —
            it does not use the shared Layout wrapper. */}
        <Route index element={<Home />} />
        {/* Agent connector sign-in: no app chrome, no check-in gate. */}
        <Route path="oauth/consent" element={<OAuthConsent />} />
        <Route element={<Layout />}>
          <Route path="intake" element={<Intake />} />
          <Route path="sourcing" element={<Sourcing />} />
          <Route path="quote-builder" element={<QuoteBuilder />} />
          <Route path="pipeline" element={<Pipeline />} />
          <Route path="ledger" element={<Ledger />} />
          <Route path="crosshairs" element={<Crosshairs />} />
          <Route path="wins" element={<Wins />} />
          <Route path="okrs" element={<Okrs />} />
          <Route path="planning" element={<Planning />} />
          <Route path="projects/:id" element={<ProjectDetail />} />
          <Route path="deals/:id" element={<DealDetail />} />
          <Route path="brewing" element={<Brewing />} />
          <Route path="learning-hub" element={<LearningHub />} />
          {/* /contacts moved to /people; the redirect keeps old links working. */}
          <Route path="contacts" element={<Navigate to="/people" replace />} />
          <Route path="companies" element={<Companies />} />
          <Route path="people" element={<People />} />
          <Route path="logistics" element={<Logistics />} />
          <Route path="triage" element={<Triage />} />
          <Route path="seo" element={<Seo />} />
          <Route path="content" element={<Content />} />
          <Route path="agents" element={<Agents />} />
          <Route path="settings" element={<Settings />} />
        </Route>
      </Routes>
    </CheckInProvider>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}
