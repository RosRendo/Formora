import { Component } from "react";
import { Button } from "@/components/ui/button";

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: "" };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || "An unexpected rendering error occurred.",
    };
  }

  componentDidCatch(error, info) {
    console.error("[Skemat ErrorBoundary]", error, info?.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen w-full items-center justify-center bg-background px-6 text-foreground">
          <div className="w-full max-w-md rounded-lg border hairline bg-card p-6 space-y-4">
            <div className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
              Skemat // Runtime Recovery
            </div>
            <h1 className="text-lg font-semibold tracking-tight">Something went wrong</h1>
            <p className="text-xs text-muted-foreground leading-relaxed">
              The interface hit an unexpected error. Your saved blueprints are safe in the database.
            </p>
            <div className="flex items-center gap-2 pt-2">
              <Button
                size="sm"
                onClick={() => window.location.reload()}
                className="h-9 bg-foreground text-background hover:bg-foreground/90 text-xs"
              >
                Reload page
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  window.location.href = "/dashboard";
                }}
                className="h-9 text-xs"
              >
                Go to Dashboard
              </Button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
