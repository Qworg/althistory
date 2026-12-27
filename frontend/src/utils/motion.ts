import { useGlobalStore } from '@/stores/globalStore'

/**
 * Whether the person asks for less motion, by the system's setting or the
 * app's. CSS animations and transitions follow the rule in index.css; what a
 * script moves (d3 and Cytoscape glides, smooth scrolling) asks here, each time
 * it moves something, so that a change of the setting counts at once.
 */
export function prefersReducedMotion(): boolean {
  if (useGlobalStore.getState()?.userPreferences?.accessibility?.reducedMotion) return true
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches)
}

/** How long an animation of `ms` runs: not at all with reduced motion. */
export function motionMs(ms: number): number {
  return prefersReducedMotion() ? 0 : ms
}

/** `smooth`, or a jump with reduced motion. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth'
}
