import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
} from 'react'
import './RibbonScrollRow.css'

/** Visible overflow navigation even when the OS hides horizontal scrollbars. */
export function RibbonScrollRow({
  children,
  className = '',
  ref: externalRef,
  ...props
}: ComponentPropsWithRef<'div'>) {
  const root = useRef<HTMLDivElement>(null)
  useImperativeHandle(externalRef, () => root.current!)
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false })
  const chinese =
    typeof document !== 'undefined' &&
    (!document.documentElement.lang || document.documentElement.lang.startsWith('zh'))

  const update = useCallback(() => {
    const row = root.current!
    const view = viewport.current!
    const body = content.current!
    const style = getComputedStyle(row)
    // Measure against the whole row, not the space left after the arrows, to
    // avoid keeping arrows around when a resize makes the contents fit.
    const available =
      row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const overflow = row.clientWidth > 0 && body.scrollWidth > available + 1
    const next = {
      overflow,
      left: view.scrollLeft > 1,
      right: view.scrollLeft + view.clientWidth < view.scrollWidth - 1,
    }
    setEdges((previous) =>
      previous.overflow === next.overflow &&
      previous.left === next.left &&
      previous.right === next.right
        ? previous
        : next,
    )
  }, [])

  useLayoutEffect(() => {
    const row = root.current!
    const view = viewport.current!
    const body = content.current!
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(row)
    observer?.observe(view)
    observer?.observe(body)
    view.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      view.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [children, update])

  const scroll = (direction: number) => {
    const view = viewport.current!
    view.scrollBy({ left: direction * Math.max(80, view.clientWidth * 0.75), behavior: 'instant' })
    update()
  }
  const arrow = (direction: -1 | 1, enabled: boolean) => {
    const label = chinese
      ? direction < 0
        ? '向左滚动工具栏'
        : '向右滚动工具栏'
      : direction < 0
        ? 'Scroll toolbar left'
        : 'Scroll toolbar right'
    return (
      <button
        type="button"
        className="ribbon-scroll-button"
        hidden={!edges.overflow}
        disabled={!enabled}
        aria-label={label}
        title={label}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => scroll(direction)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d={direction < 0 ? 'M10 3 5 8l5 5' : 'm6 3 5 5-5 5'}
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    )
  }
  return (
    <div {...props} ref={root} className={`${className} ribbon-scroll-row`}>
      {arrow(-1, edges.left)}
      <div ref={viewport} className="ribbon-scroll-viewport">
        <div ref={content} className="ribbon-scroll-content">
          {children}
        </div>
      </div>
      {arrow(1, edges.right)}
    </div>
  )
}
