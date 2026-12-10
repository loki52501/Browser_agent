import type { QueryResult, QueryResultRow } from "pg";
import type { AgentLimits, ModelRole, ProviderId, ProviderKind, ProviderModel, RoleAssignment } from "../providers";
import type { SaveProviderInput, Store, StoredProvider } from "./Store";

type Row = Record<string, unknown>;
type Query = (text: string, values?: unknown[]) => Promise<QueryResult<QueryResultRow>>;

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function mapProvider(row: Row): StoredProvider {
  return {
    id: String(row.id) as ProviderId,
    name: String(row.name),
    kind: String(row.kind) as ProviderKind,
    baseUrl: String(row.base_url),
    apiKeyEnc: row.api_key_enc == null ? null : String(row.api_key_enc),
    keyHint: row.key_hint == null ? null : String(row.key_hint),
    headers: (row.headers_json ?? {}) as Record<string, string>,
    timeoutMs: Number(row.timeout_ms),
    maxRetries: Number(row.max_retries),
    enabled: Boolean(row.enabled),
    builtin: Boolean(row.builtin),
    models: (row.models_json ?? []) as ProviderModel[],
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapRoles(value: unknown): RoleAssignment[] {
  return (Array.isArray(value) ? value : []).map((r: Row) => ({
    role: String(r.role) as ModelRole,
    providerId: String(r.providerId) as ProviderId,
    model: String(r.model),
    effort: (r.effort ?? null) as RoleAssignment["effort"],
    maxTokens: r.maxTokens == null ? null : Number(r.maxTokens),
  }));
}

/** The settings page's tables (migrations 007 and 008), on the store's connection or transaction. */
export function pgModelSettings(query: Query): Store["modelSettings"] {
  return {
    load: async () => {
      const providers = await query(`SELECT * FROM model_providers ORDER BY builtin DESC, created_at, id`);
      const settings = await query(
        `SELECT roles_json, limits_json, time_zone,
                GREATEST(updated_at, (SELECT max(updated_at) FROM model_providers)) AS updated_at
         FROM model_settings WHERE id = 1`,
      );
      const row = settings.rows[0] as Row | undefined;
      return {
        providers: providers.rows.map(mapProvider),
        roles: mapRoles(row?.roles_json),
        limits: (row?.limits_json ?? null) as Partial<AgentLimits> | null,
        timeZone: row?.time_zone == null ? null : String(row.time_zone),
        updatedAt: row ? iso(row.updated_at) : new Date(0).toISOString(),
      };
    },

    saveProvider: async (p: SaveProviderInput) => {
      const res = await query(
        `INSERT INTO model_providers
           (id, name, kind, base_url, api_key_enc, key_hint, headers_json, timeout_ms, max_retries, enabled, builtin, models_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           kind = EXCLUDED.kind,
           base_url = EXCLUDED.base_url,
           api_key_enc = EXCLUDED.api_key_enc,
           key_hint = EXCLUDED.key_hint,
           headers_json = EXCLUDED.headers_json,
           timeout_ms = EXCLUDED.timeout_ms,
           max_retries = EXCLUDED.max_retries,
           enabled = EXCLUDED.enabled,
           builtin = EXCLUDED.builtin,
           models_json = EXCLUDED.models_json,
           updated_at = clock_timestamp()
         RETURNING *`,
        [
          p.id,
          p.name,
          p.kind,
          p.baseUrl,
          p.apiKeyEnc,
          p.keyHint,
          JSON.stringify(p.headers),
          p.timeoutMs,
          p.maxRetries,
          p.enabled,
          p.builtin,
          JSON.stringify(p.models),
        ],
      );
      return mapProvider(res.rows[0] as Row);
    },

    deleteProvider: async (id: ProviderId) => {
      // A deletion is a change too: it moves model_settings.updated_at.
      const res = await query(
        `WITH gone AS (DELETE FROM model_providers WHERE id = $1 RETURNING id),
              touched AS (
                UPDATE model_settings SET updated_at = clock_timestamp()
                WHERE id = 1 AND EXISTS (SELECT 1 FROM gone)
              )
         SELECT count(*)::int AS n FROM gone`,
        [id],
      );
      return Number((res.rows[0] as Row).n) > 0;
    },

    saveRoles: async (roles: RoleAssignment[]) => {
      await query(
        `INSERT INTO model_settings (id, roles_json) VALUES (1, $1::jsonb)
         ON CONFLICT (id) DO UPDATE SET roles_json = EXCLUDED.roles_json, updated_at = clock_timestamp()`,
        [JSON.stringify(roles)],
      );
    },

    saveLimits: async (limits: AgentLimits) => {
      await query(
        `INSERT INTO model_settings (id, limits_json) VALUES (1, $1::jsonb)
         ON CONFLICT (id) DO UPDATE SET limits_json = EXCLUDED.limits_json, updated_at = clock_timestamp()`,
        [JSON.stringify(limits)],
      );
    },

    saveTimeZone: async (timeZone: string) => {
      await query(
        `INSERT INTO model_settings (id, time_zone) VALUES (1, $1)
         ON CONFLICT (id) DO UPDATE SET time_zone = EXCLUDED.time_zone, updated_at = clock_timestamp()`,
        [timeZone],
      );
    },
  };
}
