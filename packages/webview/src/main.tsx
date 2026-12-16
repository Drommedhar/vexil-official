import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './styles.css';

interface ErrorBoundaryState {
  error: Error | null;
}

class HarnessErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="dh-empty" style={{ textAlign: 'left' }}>
          <strong style={{ color: 'var(--dh-err)' }}>Vexil UI error:</strong>
          <pre className="dh-pre">{this.state.error.stack || this.state.error.message}</pre>
          <button
            type="button"
            className="dh-btn"
            style={{ marginTop: 8 }}
            onClick={() => this.setState({ error: null })}
          >
            Retry Render
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <React.StrictMode>
      <HarnessErrorBoundary>
        <App />
      </HarnessErrorBoundary>
    </React.StrictMode>,
  );
}
