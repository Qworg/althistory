import type { ApiKey, UpdateApiKeyRequest } from '@/types'
import { currentApiKeyPrefix } from '@/services/currentApiKey'

/**
 * What an update would take from the key this browser is using, in words, or
 * nothing when it is another key or the change takes nothing away.
 */
export function ownKeyRisks(key: ApiKey, request: UpdateApiKeyRequest, ownPrefix = currentApiKeyPrefix()): string[] {
  if (!ownPrefix || key.keyPrefix !== ownPrefix) return []
  const risks: string[] = []
  if (request.permissions && key.permissions.includes('admin') && !request.permissions.includes('admin')) {
    risks.push('Without Admin it can no longer manage keys, so this browser could not undo the change; another admin key could.')
  }
  const before = key.allowedGraphs
  const after = request.allowedGraphs
  if (after !== undefined && after !== '*') {
    const lost = before === '*' || !Array.isArray(before) || before.some((graphId) => !after.includes(graphId))
    if (lost) risks.push('It would no longer reach every graph it reaches now: a graph left out refuses this browser.')
  }
  return risks
}
