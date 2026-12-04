import { Link } from 'react-router'

/** The actor view opened on one actor: an address that can be linked, shared or reloaded. */
function actorViewPath(name: string): string {
  return `/actor-perspective?actor=${encodeURIComponent(name)}`
}

/**
 * An actor's (or target's) name, linked to the actor view opened on it. The
 * selection is shared across the views, so the event selected here is still
 * selected there.
 */
export function ActorLink({ name, className = '' }: { name: string; className?: string }) {
  if (!name.trim()) return <span className={className}>{name}</span>
  return (
    <Link
      to={actorViewPath(name)}
      title={`The history from ${name}’s side`}
      className={`rounded-sm underline decoration-line underline-offset-2 hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected ${className}`}
    >
      {name}
    </Link>
  )
}
