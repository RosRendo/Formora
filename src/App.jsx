import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate, useLocation } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import { Toaster } from "@/components/ui/sonner";
import { AuthProvider, useAuth } from "@/context/AuthContext";
import { ProjectProvider } from "@/context/ProjectContext";
import ErrorBoundary from "@/components/ErrorBoundary";
import { PageLoading } from "@/components/common";
import Landing from "@/pages/Landing";
import Login from "@/pages/Login";
import AuthCallback from "@/pages/AuthCallback";

const AppShell = lazy(() => import("@/components/layout/AppShell"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const Projects = lazy(() => import("@/pages/Projects"));
const NewProject = lazy(() => import("@/pages/NewProject"));
const Overview = lazy(() => import("@/pages/Overview"));
const Brief = lazy(() => import("@/pages/Brief"));
const Requirements = lazy(() => import("@/pages/Requirements"));
const Features = lazy(() => import("@/pages/Features"));
const TechStack = lazy(() => import("@/pages/TechStack"));
const Architecture = lazy(() => import("@/pages/Architecture"));
const DatabaseDesigner = lazy(() => import("@/pages/DatabaseDesigner"));
const ApiExplorer = lazy(() => import("@/pages/ApiExplorer"));
const ModuleDocs = lazy(() => import("@/pages/ModuleDocs"));
const Roadmap = lazy(() => import("@/pages/Roadmap"));
const UserFlows = lazy(() => import("@/pages/UserFlows"));
const UiBlueprint = lazy(() => import("@/pages/UiBlueprint"));
const SecurityPlan = lazy(() => import("@/pages/SecurityPlan"));
const TestingCenter = lazy(() => import("@/pages/TestingCenter"));
const DeploymentCenter = lazy(() => import("@/pages/DeploymentCenter"));
const DecisionLog = lazy(() => import("@/pages/DecisionLog"));
const ProjectSettings = lazy(() => import("@/pages/ProjectSettings"));
const LaterPhase = lazy(() => import("@/pages/LaterPhase"));
const Billing = lazy(() => import("@/pages/Billing"));
const Terms = lazy(() => import("@/pages/Terms"));
const Privacy = lazy(() => import("@/pages/Privacy"));
const Refund = lazy(() => import("@/pages/Refund"));

function Protected({ children }) {
  const { user } = useAuth();
  const loc = useLocation();
  if (user === null) return <PageLoading />;
  if (user === false) return <Navigate to="/login" state={{ from: loc.pathname }} replace />;
  return children;
}

function FallbackRoute() {
  const { user } = useAuth();
  if (user === null) return <PageLoading />;
  return <Navigate to={user ? "/dashboard" : "/"} replace />;
}

function AppRouter() {
  return (
    <Suspense fallback={<PageLoading />}>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/login" element={<Login />} />
        <Route path="/auth/callback" element={<AuthCallback />} />
        <Route path="/terms" element={<Terms />} />
        <Route path="/privacy" element={<Privacy />} />
        <Route path="/refund" element={<Refund />} />
        <Route path="/refund-policy" element={<Navigate to="/refund" replace />} />
        <Route path="/register" element={<Navigate to="/login?mode=register" replace />} />
        <Route element={<Protected><AppShell /></Protected>}>
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/projects" element={<Projects />} />
          <Route path="/projects/new" element={<NewProject />} />
          <Route path="/billing" element={<Billing />} />
        </Route>
        <Route path="/p/:pid" element={<Protected><ProjectProvider><AppShell /></ProjectProvider></Protected>}>
          <Route index element={<Overview />} />
          <Route path="brief" element={<Brief />} />
          <Route path="requirements" element={<Requirements />} />
          <Route path="features" element={<Features />} />
          <Route path="flows" element={<UserFlows />} />
          <Route path="ui" element={<UiBlueprint />} />
          <Route path="stack" element={<TechStack />} />
          <Route path="architecture" element={<Architecture />} />
          <Route path="database" element={<DatabaseDesigner />} />
          <Route path="api" element={<ApiExplorer />} />
          <Route path="docs" element={<ModuleDocs />} />
          <Route path="security" element={<SecurityPlan />} />
          <Route path="roadmap" element={<Roadmap />} />
          <Route path="testing" element={<TestingCenter />} />
          <Route path="deployment" element={<DeploymentCenter />} />
          <Route path="decisions" element={<DecisionLog />} />
          <Route path="settings" element={<ProjectSettings />} />
          <Route path=":later" element={<LaterPhase />} />
        </Route>
        <Route path="*" element={<FallbackRoute />} />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem={false}>
        <AuthProvider>
          <BrowserRouter>
            <AppRouter />
          </BrowserRouter>
          <Toaster position="bottom-right" />
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
