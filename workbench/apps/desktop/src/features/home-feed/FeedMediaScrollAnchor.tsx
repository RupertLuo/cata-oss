import { Component, type ReactNode, type RefObject } from "react";

type Props = { root: RefObject<HTMLElement | null>; mediaKey: string; layoutKey: string; children: ReactNode };
type Anchor = { root: HTMLElement; target: HTMLElement; top: number } | null;

/** React's pre-commit snapshot keeps an existing heading in place when a cover
 * is inserted above it. Explicit navigation/reordering keeps its own behavior. */
export class FeedMediaScrollAnchor extends Component<Props, object, Anchor> {
  getSnapshotBeforeUpdate(previous: Props): Anchor {
    const root = this.props.root.current;
    if (!root || root.scrollTop <= 0 || previous.layoutKey !== this.props.layoutKey || previous.mediaKey === this.props.mediaKey) return null;
    const bounds = root.getBoundingClientRect();
    const target = [...root.querySelectorAll<HTMLElement>("[data-feed-event-id] h3")]
      .find(node => { const rect = node.getBoundingClientRect(); return rect.bottom > bounds.top && rect.top < bounds.bottom; });
    return target ? { root, target, top: target.getBoundingClientRect().top - bounds.top } : null;
  }
  componentDidUpdate(_previous: Props, _state: object, anchor: Anchor) {
    if (!anchor?.target.isConnected) return;
    anchor.root.scrollTop += anchor.target.getBoundingClientRect().top - anchor.root.getBoundingClientRect().top - anchor.top;
  }
  render() { return this.props.children; }
}
