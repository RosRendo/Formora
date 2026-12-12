import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { http } from "@/lib/api";
import { useAuth } from "@/context/AuthContext";

export default function AuthCallback() {
  const done = useRef(false);
  const nav = useNavigate();
  const { setUser } = useAuth();

  useEffect(() => {
    if (done.current) return;
    done.current = true;

    const searchParams = new URLSearchParams(window.location.search);
    const code = searchParams.get("code");
    const state = searchParams.get("state");

    const onSuccess = ({ data }) => {
      setUser(data);
      window.history.replaceState(null, "", "/dashboard");
      nav("/dashboard", { replace: true });
    };

    const onError = (err) => {
      setUser(false);
      const msg = err?.response?.data?.detail || "Google sign-in failed. Please try again.";
      window.history.replaceState(null, "", "/login");
      nav("/login", { replace: true, state: { error: msg } });
    };

    if (code && state) {
      const redirect_uri = window.location.origin + window.location.pathname;
      http
        .post("/auth/google/callback", { code, state, redirect_uri })
        .then(onSuccess)
        .catch(onError);
    } else {
      onError({
        response: {
          data: { detail: "Incomplete Google OAuth callback parameters. Please try signing in again." },
        },
      });
    }
  }, [nav, setUser]);

  return (
    <div className="flex h-screen w-full items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-3 text-muted-foreground text-sm">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
        <span>Completing Google sign-in...</span>
      </div>
    </div>
  );
}
