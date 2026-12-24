/**
 * Simple table/plain formatter for human developer CLI use.
 */
export function formatPlain(data: unknown): string {
  if (data === null || data === undefined) {
    return 'None';
  }

  if (typeof data === 'string' || typeof data === 'number' || typeof data === 'boolean') {
    return String(data);
  }

  if (Array.isArray(data)) {
    if (data.length === 0) return '[] (empty)';
    // If array of objects with id/name or id/desc
    const sample = data[0];
    if (typeof sample === 'object' && sample !== null) {
      return data
        .map((item, idx) => {
          // A link is named by what it joins.
          if (item.causeId && item.effectId) {
            const how = [item.type, item.weight].filter((part) => part !== undefined).join(', ');
            const why = item.reasoning ? `: ${item.reasoning}` : '';
            return `${item.id || `#${idx + 1}`}: ${item.causeId} -> ${item.effectId}${how ? ` (${how})` : ''}${why}`;
          }
          // A version, or a staged ingestion job.
          if (item.version && item.operation) {
            return `${item.version}: ${item.description || item.operation} [${item.timestamp}]`;
          }
          if (item.jobId) return `${item.jobId}: ${item.status}, ${item.events} events [${item.createdAt}]`;
          const id = item.id || `#${idx + 1}`;
          const name = item.name || item.description || item.status || '';
          // A world's date as it writes it, when the output carries one.
          const when =
            item.worldDate ?? item.timestamp ?? (item.worldStart ? `${item.worldStart} – ${item.worldEnd}` : undefined);
          const extra = when ? ` [${when}]` : '';
          return `${id}: ${name}${extra}`;
        })
        .join('\n');
    }
    // A causal path reads as a chain.
    return data.map((item) => (Array.isArray(item) ? item.join(' -> ') : item)).join('\n');
  }

  if (typeof data === 'object') {
    const lines: string[] = [];
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (typeof v === 'object' && v !== null) {
        lines.push(`${k}: ${JSON.stringify(v)}`);
      } else {
        lines.push(`${k}: ${v}`);
      }
    }
    return lines.join('\n');
  }

  return JSON.stringify(data, null, 2);
}
