import { Component, type ReactNode } from 'react';

/** Without this, one unexpected value would leave a blank page. `resetKey` changes with the address, so other pages still open. */
export class ErrorBoundary extends Component<{ resetKey: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidUpdate(before: { resetKey: string }) {
    if (this.state.failed && before.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <div className="problem" role="alert"><p>This page could not be shown.</p><button className="quiet" onClick={() => window.location.reload()}>Load it again</button></div>;
  }
}
