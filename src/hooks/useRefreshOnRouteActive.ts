import { useEffect, useRef } from 'react'
import type { Route } from '../navigation'

/**
 * Re-run a page's silent refresh when the user navigates back to it. Visited pages stay mounted
 * (hidden) so switching back is instant; this keeps their data fresh without showing a spinner.
 */
export function useRefreshOnRouteActive(route: Route, refresh: () => void): void {
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    const handleActive = (event: Event) => {
      const detail = (event as CustomEvent<{ route?: string }>).detail
      if (detail?.route === route) refreshRef.current()
    }
    window.addEventListener('csw-route-active', handleActive)
    return () => window.removeEventListener('csw-route-active', handleActive)
  }, [route])
}
