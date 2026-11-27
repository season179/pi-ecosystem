// Derived from official 0.7.0 core/hindsight.ts and knowledge-tools.ts (MIT).
// Patch: Retain/Recall/Reflect/page reads and guarded curation; abortable transport, no setup/deletes/retries.
import { setTimeout as delay } from 'node:timers/promises';
import type { ObservationScopes } from './defaults.js';

export interface RetainOptions {
  timestamp: string;
  metadata: Record<string, string>;
  operationId: string;
}
/** RecallResult fields verified against Hindsight HTTP API 0.10.1. */
export interface RecalledMemory {
  id: string;
  text: string;
  context?: string;
  /** Undefined means provenance is missing, malformed, or incompletely expanded. */
  sources?: Array<{ documentId: string; sessionId?: string }>;
}

/** Resolve ALL contributing facts, never infer provenance from text or timestamps. */
function recallSources(memory: any, sourceFacts: any): RecalledMemory['sources'] {
  const source = (fact: any) => {
    if (!fact || !['world', 'experience'].includes(fact.type) ||
        typeof fact.document_id !== 'string' || !fact.document_id.trim() ||
        (fact.source_fact_ids != null && (!Array.isArray(fact.source_fact_ids) || fact.source_fact_ids.length))) return undefined;
    const metadata = fact.metadata;
    if (metadata != null && (typeof metadata !== 'object' || Array.isArray(metadata) ||
        (metadata.session_id != null && typeof metadata.session_id !== 'string'))) return undefined;
    return { documentId: fact.document_id, ...(metadata?.session_id ? { sessionId: metadata.session_id } : {}) };
  };
  if (memory.type !== 'observation') {
    const fact = source(memory);
    return fact ? [fact] : undefined;
  }
  const ids = memory.source_fact_ids;
  if (!Array.isArray(ids) || !ids.length || !sourceFacts || typeof sourceFacts !== 'object' || Array.isArray(sourceFacts)) return undefined;
  const sources: NonNullable<RecalledMemory['sources']> = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !Object.hasOwn(sourceFacts, id) || sourceFacts[id]?.id !== id) return undefined;
    const fact = source(sourceFacts[id]);
    if (!fact) return undefined;
    sources.push(fact);
  }
  return sources;
}
export interface ClientOptions {
  apiUrl: string; apiToken?: string; bank: string;
  observationScopes: ObservationScopes;
  guard: () => void;
  signal: AbortSignal;
  fetch?: typeof fetch;
}
export const RECALL_DEFAULTS = { types: ['world', 'experience', 'observation'], budget: 'low', max_tokens: 2000 };
const CURATION_PAGE = 200; // keeps each list response well under the 1 MiB body limit
const CURATION_MAX_FACTS = 5000;
const PAGE_LIST_MAX = 25;

function hasNotFoundDetail(text: string, expected: string): boolean {
  try {
    const body: unknown = JSON.parse(text);
    return body !== null && typeof body === 'object' && Object.keys(body).length === 1 &&
      'detail' in body && body.detail === expected;
  } catch {
    return false;
  }
}

export class HindsightClient {
  constructor(readonly options: ClientOptions) {}
  bankUrl(suffix = ''): string {
    return `${this.options.apiUrl.replace(/\/$/, '')}/v1/default/banks/${encodeURIComponent(this.options.bank)}${suffix}`;
  }
  async request(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, allowMissing: boolean | 'route' | 'bank' = false): Promise<any> {
    const { signal, guard } = this.options;
    guard(); signal.throwIfAborted();
    // Also bound fetch implementations that fail to honor AbortSignal.
    return await new Promise((resolve, reject) => {
      const abort = () => reject(new Error('Hindsight request cancelled or deadline exceeded; write outcome may be unknown'));
      signal.addEventListener('abort', abort, { once: true });
      void (async () => {
        try {
          const response = await (this.options.fetch ?? fetch)(url, {
            method, signal, redirect: 'error',
            headers: { 'Content-Type': 'application/json', ...(this.options.apiToken ? { Authorization: `Bearer ${this.options.apiToken}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          guard(); signal.throwIfAborted();
          const checkNotFound = response.status === 404 && (allowMissing === 'route' || allowMissing === 'bank');
          if (response.status === 404 && allowMissing === true) { await response.body?.cancel(); resolve(undefined); return; }
          if (!response.ok && !checkNotFound) { await response.body?.cancel(); throw new Error(`Hindsight HTTP ${response.status}; no automatic retry`); }
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = []; let bytes = 0;
          if (reader) try {
            for (;;) {
              const part = await reader.read(); guard(); signal.throwIfAborted();
              if (part.done) break;
              bytes += part.value.byteLength;
              if (bytes > 1_048_576) { await reader.cancel(); throw new Error('Hindsight response exceeds safety limit'); }
              chunks.push(part.value);
            }
          } finally { reader.releaseLock(); }
          const text = Buffer.concat(chunks).toString('utf8');
          if (checkNotFound) {
            const expected = allowMissing === 'bank' ? `Bank '${this.options.bank}' not found` : 'Not Found';
            if (!hasNotFoundDetail(text, expected)) throw new Error('Hindsight HTTP 404; no automatic retry');
            resolve(undefined);
          } else {
            resolve(text ? JSON.parse(text) : {});
          }
        } catch (error) {
          // Never expose fetch URLs, tokens, server bodies or parser excerpts.
          reject(error instanceof Error && error.message.startsWith('Hindsight ') ? error : new Error('Hindsight request failed; write outcome may be unknown'));
        } finally { signal.removeEventListener('abort', abort); }
      })();
    });
  }
  async supportsIdempotentRetain(): Promise<boolean> {
    const root = this.options.apiUrl.replace(/\/$/, '');
    let value = await this.request('GET', `${root}/v1/version`, undefined, 'route');
    if (value === undefined) value = await this.request('GET', `${root}/version`);
    const version = value?.api_version;
    if (typeof version !== 'string') return false;
    const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+])/.exec(version);
    if (!match) return false;
    const [, major, minor, patch] = match.map(Number);
    return major > 0 || minor > 8 || (minor === 8 && patch >= 6);
  }
  async requireDocumentTextStorage(document: 'new' | 'existing'): Promise<void> {
    const value = await this.request('GET', this.bankUrl('/config'), undefined, document === 'new' ? 'bank' : false).catch(() => null);
    if (value === undefined && document === 'new') return;
    if (value?.bank_id !== this.options.bank || value?.config?.store_document_text !== true)
      throw new Error('Hindsight bank document text storage is disabled or unverified; append blocked');
  }
  async retain(content: string, context: string, documentId: string, tags: string[], strategy: string, opts: RetainOptions): Promise<string> {
    const configured = this.options.observationScopes;
    const scopes = configured === 'per_source'
      ? [[], ...[...new Set(tags.filter(t => t.startsWith('source:')))].sort().map(t => [t])]
      : configured;
    const value = await this.request('POST', this.bankUrl('/memories'), {
      items: [{ content, context, document_id: documentId, tags, strategy,
        observation_scopes: scopes, timestamp: opts.timestamp, metadata: opts.metadata,
        update_mode: 'append' }],
      async: true, operation_id: opts.operationId,
    });
    if (value?.operation_id !== opts.operationId) throw new Error('Hindsight did not confirm the deterministic operation ID; outcome unknown');
    return value.operation_id;
  }
  document(id: string): Promise<any> {
    return this.request('GET', this.bankUrl(`/documents/${encodeURIComponent(id)}`), undefined, true);
  }
  async operation(id: string): Promise<any> {
    const value = await this.request('GET', this.bankUrl(`/operations/${encodeURIComponent(id)}`), undefined, true);
    if (value === undefined) return undefined;
    if (value.operation_id !== id) throw new Error('Hindsight operation identity mismatch');
    return value.status === 'not_found' ? undefined : value;
  }
  /** Discrete candidates with source provenance, not synthesized Reflect text. No entity/chunk expansion. */
  async recall(query: string, options: Record<string, unknown>): Promise<RecalledMemory[]> {
    const value = await this.request('POST', this.bankUrl('/memories/recall'), {
      ...RECALL_DEFAULTS, ...options, query,
      include: { entities: null, chunks: null, source_facts: { max_tokens: 16384 } }, trace: false,
    });
    if (!Array.isArray(value?.results) || value.results.some((x: any) =>
      typeof x?.id !== 'string' || typeof x?.text !== 'string' ||
      (x.context != null && typeof x.context !== 'string')))
      throw new Error('Hindsight invalid Recall response');
    // Apply the candidate cap AFTER provenance exclusion so self-memories cannot crowd out history.
    return value.results.map((x: any) => ({ id: x.id, text: x.text, ...(x.context ? { context: x.context } : {}),
      sources: recallSources(x, value.source_facts) }));
  }
  async reflect(query: string, budget: string): Promise<string> {
    const value = await this.request('POST', this.bankUrl('/reflect'), { query, budget });
    if (typeof value?.text !== 'string') throw new Error('Hindsight invalid Reflect response');
    return value.text.trim();
  }
  private async getWithLegacyRoute(canonical: string, legacy: string): Promise<any> {
    const value = await this.request('GET', canonical, undefined, 'route');
    return value === undefined ? this.request('GET', legacy) : value;
  }
  async searchKnowledgePages(query: string, limit: number): Promise<{
    hits: Array<{ id: string; name: string; snippet: string; sourceQuery?: string }>;
    truncated: boolean;
  }> {
    const suffix = `/search?q=${encodeURIComponent(query)}&limit=${limit}`;
    const value = await this.getWithLegacyRoute(this.bankUrl(`/pages${suffix}`), this.bankUrl(`/knowledge-base${suffix}`));
    if (!Array.isArray(value?.results)) throw new Error('Hindsight invalid knowledge-page search response');
    const hits = value.results.slice(0, limit).map((x: any) => {
      if (typeof x?.id !== 'string' || !x.id.length || x.id.length > 256 ||
          typeof x.name !== 'string' || (x.snippet != null && typeof x.snippet !== 'string'))
        throw new Error('Hindsight invalid knowledge-page search response');
      return {
        id: x.id, name: x.name, snippet: x.snippet ?? '',
        ...(typeof x.source_query === 'string' ? { sourceQuery: x.source_query } : {}),
      };
    });
    return { hits, truncated: hits.length < value.results.length };
  }
  async getPage(id: string) {
    const suffix = `/${encodeURIComponent(id)}`;
    const page = await this.getWithLegacyRoute(this.bankUrl(`/pages${suffix}`), this.bankUrl(`/knowledge-base/pages${suffix}`));
    return shapePage(page, id);
  }
  async listPages(): Promise<{ items: Array<{ id: string; name: string }>; truncated: boolean }> {
    const value = await this.request('GET', this.bankUrl('/pages/tree'));
    const invalid = () => new Error('Hindsight invalid page tree response');
    if (!Array.isArray(value?.roots)) throw invalid();
    const nodes = [...value.roots].reverse();
    const items: Array<{ id: string; name: string }> = [];
    while (nodes.length) {
      const node = nodes.pop();
      if (node?.kind === 'folder') {
        const children = node.children ?? [];
        if (!Array.isArray(children)) throw invalid();
        for (let i = children.length - 1; i >= 0; i--) nodes.push(children[i]);
      } else {
        if (node?.kind !== 'page' || typeof node.id !== 'string' ||
            !/^[A-Za-z0-9_-]{1,256}$/.test(node.id) || typeof node.name !== 'string')
          throw invalid();
        if (items.length === PAGE_LIST_MAX) return { items, truncated: true };
        items.push({ id: node.id, name: node.name });
      }
    }
    return { items, truncated: false };
  }
  /** Fact detail (0.10.1): the kind is `type`, unlike list items' `fact_type`. */
  fact(id: string): Promise<any> {
    return this.request('GET', this.bankUrl(`/memories/${encodeURIComponent(id)}`));
  }
  curate(id: string, patch: Record<string, string>): Promise<any> {
    return this.request('PATCH', this.bankUrl(`/memories/${encodeURIComponent(id)}`), patch);
  }
  /**
   * Curation state of the facts extracted from one source document, via the 0.10.1 list filters:
   * `state=invalidated` reads the archive, the default listing exposes `edited_at`. Replaying an
   * unchanged source re-extracts curated claims, so callers refuse replay when either count is
   * nonzero. Bounded and exact: a list that is unstable, oversized or not filtered throws.
   * A permanently deleted fact leaves no trace here.
   */
  async documentCuration(documentId: string): Promise<{ facts: number; edited: number; invalidated: number }> {
    const list = async (query: string) => {
      const value = await this.request('GET', this.bankUrl(`/memories/list?document_id=${encodeURIComponent(documentId)}&${query}`));
      if (!Number.isSafeInteger(value?.total) || value.total < 0 || !Array.isArray(value.items)) throw new Error('Hindsight invalid memory list response');
      if (value.items.some((item: any) => typeof item?.id !== 'string' || item.document_id !== documentId)) throw new Error('Hindsight memory list not filtered to the source document');
      return value as { total: number; items: Array<{ id: string; edited_at?: string | null }> };
    };
    const archived = await list('state=invalidated&limit=1');
    const seen = new Set<string>();
    let edited = 0, total: number | undefined;
    for (let offset = 0; total === undefined || offset < total; offset += CURATION_PAGE) {
      const page = await list(`limit=${CURATION_PAGE}&offset=${offset}`);
      if (total !== undefined && page.total !== total) throw new Error('Hindsight source facts changed during the curation check');
      total = page.total;
      if (total > CURATION_MAX_FACTS) throw new Error('Hindsight source has too many facts for a bounded curation check');
      for (const item of page.items) if (!seen.has(item.id)) { seen.add(item.id); if (item.edited_at) edited++; }
      if (!page.items.length) break;
    }
    if (seen.size !== total) throw new Error('Hindsight source fact listing incomplete; curation state unknown');
    return { facts: total, edited, invalidated: archived.total };
  }
  /** Wait for the edit's derived observations before asking manual pages to refresh.
   * Stats are cached by default; an uncached read is necessary after a just-verified PATCH.
   * This is a bounded bank-local readiness check, not proof that a page's synthesis is correct. */
  async waitForConsolidation(maxMs = 30_000): Promise<void> {
    const deadline = Date.now() + maxMs;
    const signal = AbortSignal.any([this.options.signal, AbortSignal.timeout(maxMs)]);
    const scoped = new HindsightClient({ ...this.options, signal });
    for (;;) {
      const value = await scoped.request('GET', this.bankUrl('/stats?refresh=true'));
      if (value?.bank_id !== this.options.bank || !Number.isSafeInteger(value.pending_consolidation) || value.pending_consolidation < 0 ||
        !Number.isSafeInteger(value.failed_consolidation) || value.failed_consolidation < 0)
        throw new Error('Hindsight consolidation status could not be verified');
      if (value.failed_consolidation) throw new Error('Hindsight consolidation has failed facts; page refresh deferred');
      if (value.pending_consolidation === 0) return;
      if (Date.now() >= deadline) throw new Error('Hindsight consolidation still pending; page refresh deferred');
      await delay(Math.min(2000, deadline - Date.now()), undefined, { signal });
    }
  }
  /** Request (not await) regeneration of this bank's pages after curation; returns accepted page IDs. */
  async refreshPages(max: number): Promise<string[]> {
    const value = await this.request('GET', this.bankUrl(`/mental-models?limit=${max}`));
    if (!Array.isArray(value?.items)) throw new Error('Hindsight invalid page list response');
    const accepted: string[] = [];
    for (const page of value.items.slice(0, max)) {
      if (typeof page?.id !== 'string') continue;
      await this.request('POST', this.bankUrl(`/mental-models/${encodeURIComponent(page.id)}/refresh`));
      accepted.push(page.id);
    }
    return accepted;
  }
}
function shapePage(page: unknown, id: string) {
  const p = (page ?? {}) as Record<string, unknown>;
  const body = typeof p.body === 'string' && (p.body.trim() || typeof p.markdown !== 'string') ? p.body : p.markdown;
  if (p.id !== id || typeof p.name !== 'string' || typeof body !== 'string')
    throw new Error('Hindsight invalid page response');
  return { id, name: p.name,
    ...(p.description ? { description: p.description } : {}),
    ...(Array.isArray(p.tags) && p.tags.length ? { tags: p.tags } : {}),
    ...(p.timestamp ? { last_updated_at: p.timestamp } : {}), body };
}
