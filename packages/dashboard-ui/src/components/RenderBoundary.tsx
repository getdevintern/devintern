import { Component } from "react";
import type { ReactNode } from "react";

/** Shows `fallback` instead of its children when rendering them throws. */
export class RenderBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? (
      <p role="alert" className="muted-text px-3 py-2 text-sm">
        {this.props.fallback}
      </p>
    ) : (
      this.props.children
    );
  }
}
