/**
 * The settings API's request bodies, parsed at the HTTP boundary into the shapes of
 * model/providers.ts. A bad field is a 400 that names it.
 */
import { z } from "zod";
import { MODEL_ROLES, type AgentLimits, type ProviderInput, type ProviderModel, type RoleAssignment } from "../../model/providers";
import { canonicalTimeZone } from "../../config";

export class SettingsError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

/** Header names that carry credentials: they belong in the encrypted key field, not in plain headers. */
const SECRET_HEADERS = new Set(["authorization", "proxy-authorization", "x-api-key", "api-key", "cookie"]);

const positiveInt = z.int().positive();
const price = z.number().nonnegative().finite().nullable().default(null);

const modelSchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    label: z.string().trim().max(200).default(""),
    contextWindow: positiveInt.nullable().default(null),
    maxOutputTokens: positiveInt.nullable().default(null),
    capabilities: z.object({ vision: z.boolean(), tools: z.boolean(), jsonSchema: z.boolean(), effort: z.boolean() }),
    pricing: z
      .object({ inputPerMTok: price, outputPerMTok: price, cacheReadPerMTok: price, cacheWritePerMTok: price })
      .default({ inputPerMTok: null, outputPerMTok: null, cacheReadPerMTok: null, cacheWritePerMTok: null }),
  })
  .transform((m): ProviderModel => ({ ...m, label: m.label || m.id }));

const headerName = z
  .string()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "is not a valid header name")
  .refine((name) => !SECRET_HEADERS.has(name.toLowerCase()), "carries a credential: put the key in the API key field, which is stored encrypted");

const providerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  kind: z.enum(["anthropic", "openai_compatible"]),
  baseUrl: z
    .string()
    .trim()
    .refine((s) => URL.canParse(s) && /^https?:$/.test(new URL(s).protocol), "must be an http(s) URL")
    .transform((s) => s.replace(/\/+$/, "")),
  apiKey: z.string().optional(),
  headers: z.record(headerName, z.string().regex(/^[^\r\n]*$/, "must be one line")).optional(),
  timeoutMs: z.int().min(1_000).max(600_000).optional(),
  maxRetries: z.int().min(0).max(10).optional(),
  enabled: z.boolean().optional(),
  models: z
    .array(modelSchema)
    .max(500)
    .refine((ms) => new Set(ms.map((m) => m.id)).size === ms.length, "has the same model id twice"),
});

const rolesSchema = z
  .array(
    z.object({
      role: z.enum(MODEL_ROLES),
      providerId: z.string().min(1),
      model: z.string().min(1),
      effort: z.enum(["low", "medium", "high"]).nullable().default(null),
      maxTokens: positiveInt.nullable().default(null),
    }),
  )
  .refine((rs) => new Set(rs.map((r) => r.role)).size === rs.length, "names a role twice");

const limitsSchema = z.object({
  maxHelpers: z.int().min(1).max(4),
  helperCeilingSeconds: z.int().min(60).max(3_600),
  helperMaxTurns: z.int().min(1).max(60),
  helperMaxRounds: z.int().min(1).max(10),
  seekMaxMoves: z.int().min(1).max(15),
});

const timeZoneSchema = z.object({
  timeZone: z
    .string()
    .transform((name, ctx) => canonicalTimeZone(name) ?? (ctx.addIssue("is not a time zone Intl knows (use an IANA name such as America/New_York)"), z.NEVER)),
});

const testSchema =z.object({ model: z.string().trim().min(1).optional() });

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue.path.join(".");
  throw new SettingsError(400, field ? `${field}: ${issue.message}` : issue.message, field || undefined);
}

export const parseProviderInput = (body: unknown): ProviderInput => parse(providerSchema, body);
export const parseRoles = (body: unknown): RoleAssignment[] => parse(rolesSchema, body) as RoleAssignment[];
export const parseLimits = (body: unknown): AgentLimits => parse(limitsSchema, body);
export const parseTimeZone = (body: unknown): string => parse(timeZoneSchema, body).timeZone;
export const parseTestRequest = (body: unknown): { model?: string } => parse(testSchema, body ?? {});
