import {
  Component,
  Suspense,
  createElement,
  lazy,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";

import { customerFacingFailure } from "../../presentation/customer-error";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { LoadingView } from "../../ui/components/feedback/Loading";

const FEATURE_LOAD_FAILURE = customerFacingFailure({
  code: "product_feature_load_failed",
  status: null,
  message: "此功能暂时无法加载。",
  action: "请重试；如持续发生，请重启 Cata。",
  retryable: true,
  diagnostic: null,
});

export type ProductFeatureLoader<Props extends object> = () => Promise<{
  default: ComponentType<Props>;
}>;

export const PRODUCT_FEATURE_LOAD_TIMEOUT_MS = 30_000;

function loadFeatureWithDeadline<Props extends object>(loader: ProductFeatureLoader<Props>) {
  return new Promise<Awaited<ReturnType<ProductFeatureLoader<Props>>>>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Product feature loading timed out."));
    }, PRODUCT_FEATURE_LOAD_TIMEOUT_MS);
    // Each lazy attempt owns a distinct promise. A late import may populate the
    // browser cache, but cannot resolve a timed-out attempt or replace its retry.
    try {
      loader().then(resolve, reject).finally(() => clearTimeout(timer));
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

export function ProductFeatureBoundary<Props extends object>({
  active,
  label,
  loader,
  props,
  visited,
}: {
  active: boolean;
  label: string;
  loader: ProductFeatureLoader<Props>;
  props: Props;
  visited: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const Feature = useMemo(() => lazy(() => loadFeatureWithDeadline(loader)), [attempt, loader]);
  if (!visited) return null;

  return (
    <div
      aria-hidden={!active}
      className="product-feature-boundary"
      data-testid="product-boundary"
      hidden={!active}
    >
      <ProductFeatureErrorBoundary
        key={attempt}
        fallback={(
          <div>
            <ErrorNotice context={`${label}加载失败`} failure={FEATURE_LOAD_FAILURE} />
            <button onClick={() => setAttempt((current) => current + 1)} type="button">
              重试
            </button>
          </div>
        )}
      >
        <Suspense fallback={<LoadingView label={`正在加载${label}`} variant="page" />}>
          {createElement(Feature, props)}
        </Suspense>
      </ProductFeatureErrorBoundary>
    </div>
  );
}

class ProductFeatureErrorBoundary extends Component<{
  children: ReactNode;
  fallback: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
