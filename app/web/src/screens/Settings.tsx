import { useEffect, useState } from "react";
import { api } from "../api";
import { ApiFailure } from "../api/types";
import type { AgentLimits, Effort, ModelRole, ModelSettings, ProviderId, ProviderInput, ProviderKind, ProviderModel, ProviderTestResult, ProviderView, RoleAssignment } from "../api/types";
import { Loaded, PageHead, Sheet, Tag } from "../components/ui";
import { ROLE_ORDER, ROLES, roleRefusal } from "../lib/domain";
import { ms, num } from "../lib/format";
import { useLoad } from "../lib/load";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Settings() {
  const load = useLoad(() => api.settings.get(), []);
  const [data, setData] = useState<ModelSettings>();
  useEffect(() => setData(load.data), [load.data]);
  return (
    <>
      <PageHead
        title="Settings"
        sub="Model providers, the model each role uses, the limits on helpers, and your time zone. Changes apply on the next model call; no restart. With nothing saved, the app runs on its environment settings."
      />
      <Loaded load={load} rows={10}>
        {() =>
          data ? (
            <div className="stack">
              <Roles settings={data} onSaved={setData} />
              <Providers settings={data} onChanged={() => api.settings.get().then(setData)} />
              <Limits settings={data} onSaved={setData} />
              <TimeZone settings={data} onSaved={setData} />
            </div>
          ) : null
        }
      </Loaded>
    </>
  );
}

/* ---------------- model per role ---------------- */

const pick = (r: RoleAssignment | undefined) => (r ? `${r.providerId}::${r.model}` : "");

function Roles({ settings, onSaved }: { settings: ModelSettings; onSaved: (s: ModelSettings) => void }) {
  const [draft, setDraft] = useState<RoleAssignment[]>(settings.roles);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ tone: "done" | "failed"; text: string; field?: string } | null>(null);
  useEffect(() => setDraft(settings.roles), [settings.roles]);

  const modelOf = (r: RoleAssignment) => settings.providers.find((p) => p.id === r.providerId)?.models.find((m) => m.id === r.model);
  const refusals = Object.fromEntries(draft.map((r) => [r.role, (() => {
    const m = modelOf(r);
    return m ? roleRefusal(r.role, m) : `${r.model} is no longer offered by its provider.`;
  })()]));
  const blocked = Object.values(refusals).some(Boolean);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.roles);

  const update = (role: string, patch: Partial<RoleAssignment>) => {
    setMsg(null);
    setDraft((d) => d.map((r) => (r.role === role ? { ...r, ...patch } : r)));
  };
  /** A role with no saved row runs on the app's environment model; picking a model saves one. */
  const choose = (role: ModelRole, value: string) => {
    setMsg(null);
    if (!value) return setDraft((d) => d.filter((r) => r.role !== role));
    const [providerId, model] = value.split("::") as [string, string];
    const was = draft.find((r) => r.role === role);
    const effort = settings.providers.find((p) => p.id === providerId)?.models.find((x) => x.id === model)?.capabilities.effort ? (was?.effort ?? null) : null;
    const next: RoleAssignment = { role, providerId: providerId as ProviderId, model, effort, maxTokens: was?.maxTokens ?? null };
    setDraft((d) => (d.some((r) => r.role === role) ? d.map((r) => (r.role === role ? next : r)) : [...d, next]));
  };

  const save = async () => {
    setSaving(true);
    try {
      onSaved(await api.settings.putRoles(draft));
      setMsg({ tone: "done", text: "Saved. The next model call of each role uses its new model." });
    } catch (e) {
      // The server names the field by its index in the list it was sent: "2.model".
      const index = e instanceof ApiFailure && e.field ? Number(e.field.split(".")[0]) : NaN;
      setMsg({ tone: "failed", text: errText(e), field: draft[index]?.role });
    } finally {
      setSaving(false);
    }
  };

  const byRole = new Map(draft.map((r) => [r.role, r]));
  return (
    <Sheet
      title="Model per role"
      aside={
        <>
          {dirty ? (
            <button className="btn small ghost" onClick={() => setDraft(settings.roles)}>
              Discard
            </button>
          ) : null}
          <button className="btn small primary" disabled={!dirty || blocked || saving} onClick={save}>
            {saving ? "Saving…" : "Save roles"}
          </button>
        </>
      }
      flush
    >
      <div role="table" aria-label="Model per role">
        {ROLE_ORDER.map((role) => {
          const r = byRole.get(role);
          const m = r && modelOf(r);
          const why = refusals[role];
          return (
            <div className="role-row" role="row" key={role} data-role={role}>
              <div>
                <div style={{ fontWeight: 600 }}>{ROLES[role].label}</div>
                <div className="muted" style={{ fontSize: 12 }}>{ROLES[role].does}</div>
              </div>
              <label className="field">
                <span>Model</span>
                <select
                  className="select"
                  aria-label={`${ROLES[role].label} model`}
                  aria-invalid={why ? true : undefined}
                  value={pick(r)}
                  onChange={(e) => choose(role, e.target.value)}
                >
                  <option value="">The app's default (from its environment)</option>
                  {settings.providers.map((p) => (
                    <optgroup key={p.id} label={`${p.name}${p.enabled ? "" : " (off)"}`}>
                      {p.models.map((x) => {
                        const no = roleRefusal(role, x);
                        return (
                          <option key={x.id} value={`${p.id}::${x.id}`}>
                            {x.label} ({x.id}){no ? " – no tool calling" : ""}
                          </option>
                        );
                      })}
                    </optgroup>
                  ))}
                </select>
                {why ? (
                  <span className="field-error" role="alert">
                    {why}
                  </span>
                ) : msg?.field === role ? (
                  <span className="field-error" role="alert">{msg.text}</span>
                ) : null}
              </label>
              <label className="field">
                <span>Effort</span>
                <select className="select" aria-label={`${ROLES[role].label} effort`} disabled={!r || !m?.capabilities.effort} value={r?.effort ?? ""} onChange={(e) => update(role, { effort: (e.target.value || null) as Effort | null })}>
                  <option value="">call site's own</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                </select>
              </label>
              <label className="field">
                <span>Max tokens</span>
                <input className="input mono" inputMode="numeric" aria-label={`${ROLES[role].label} max tokens`} placeholder="call site's own" disabled={!r} value={r?.maxTokens ?? ""} onChange={(e) => update(role, { maxTokens: e.target.value.trim() ? Math.max(1, Number(e.target.value.replace(/\D/g, ""))) : null })} />
              </label>
            </div>
          );
        })}
      </div>
      {msg && !msg.field ? (
        <div className="notice" data-tone={msg.tone} role="status" style={{ margin: 12 }}>
          {msg.text}
        </div>
      ) : null}
    </Sheet>
  );
}

/* ---------------- providers ---------------- */

const emptyModel = (): ProviderModel => ({
  id: "",
  label: "",
  contextWindow: null,
  maxOutputTokens: null,
  capabilities: { vision: false, tools: true, jsonSchema: false, effort: false },
  pricing: { inputPerMTok: null, outputPerMTok: null, cacheReadPerMTok: null, cacheWritePerMTok: null },
});

function Providers({ settings, onChanged }: { settings: ModelSettings; onChanged: () => void }) {
  const [editing, setEditing] = useState<ProviderView | "new" | null>(null);
  return (
    <Sheet
      title="Providers"
      aside={
        <button className="btn small" onClick={() => setEditing("new")} disabled={editing !== null}>
          Add provider
        </button>
      }
      flush
    >
      {editing === "new" ? <ProviderForm base={null} onDone={(changed) => { setEditing(null); if (changed) onChanged(); }} /> : null}
      {settings.providers.map((p) =>
        editing !== "new" && editing?.id === p.id ? (
          <ProviderForm key={p.id} base={p} onDone={(changed) => { setEditing(null); if (changed) onChanged(); }} />
        ) : (
          <ProviderCard key={p.id} p={p} roles={settings.roles} onEdit={() => setEditing(p)} onChanged={onChanged} busy={editing !== null} />
        ),
      )}
    </Sheet>
  );
}

function ProviderCard({ p, roles, onEdit, onChanged, busy }: { p: ProviderView; roles: RoleAssignment[]; onEdit: () => void; onChanged: () => void; busy: boolean }) {
  const [testModel, setTestModel] = useState(p.models[0]?.id ?? "");
  const [test, setTest] = useState<ProviderTestResult | "running" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const used = roles.filter((r) => r.providerId === p.id).map((r) => ROLES[r.role].label);
  const runTest = async () => {
    setTest("running");
    try {
      setTest(await api.settings.testProvider(p.id, testModel));
    } catch (e) {
      setTest({ ok: false, model: testModel, ms: 0, error: errText(e), reply: null });
    }
  };
  const remove = async () => {
    if (!confirm(`Delete the provider ${p.name}? Its key is deleted with it.`)) return;
    try {
      await api.settings.deleteProvider(p.id);
      onChanged();
    } catch (e) {
      setErr(errText(e));
    }
  };
  return (
    <div className="provider" data-provider={p.id}>
      <div className="provider-head">
        <h3>{p.name}</h3>
        <Tag mono>{p.kind}</Tag>
        {p.builtin ? <Tag>built in</Tag> : null}
        {!p.enabled ? <Tag tone="needs">off</Tag> : null}
        <span className="mono graphite">{p.baseUrl}</span>
        <span className="graphite">{p.hasKey ? <>key ending <span className="mono">{p.keyHint}</span></> : p.builtin ? "key from ANTHROPIC_API_KEY" : "no key"}</span>
        {used.length ? <span className="muted">used by {used.join(", ")}</span> : null}
        <span style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center" }}>
          <select className="select" aria-label={`Model to test on ${p.name}`} value={testModel} onChange={(e) => setTestModel(e.target.value)}>
            {p.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
              </option>
            ))}
          </select>
          <button className="btn small" onClick={runTest} disabled={!testModel || test === "running"}>
            {test === "running" ? "Testing…" : "Test connection"}
          </button>
          <button className="btn small" onClick={onEdit} disabled={busy}>
            Edit
          </button>
          <button className="btn small danger" onClick={remove} disabled={p.builtin || busy} title={p.builtin ? "The built-in provider can't be deleted" : undefined}>
            Delete
          </button>
        </span>
      </div>
      {test && test !== "running" ? (
        <div className="notice" data-tone={test.ok ? "done" : "failed"} role="status" style={{ margin: "0 14px 10px" }}>
          {test.ok ? `Connected: ${test.model} answered "${test.reply}" in ${ms(test.ms)}.` : `Failed: ${test.error}`}
        </div>
      ) : null}
      {err ? (
        <div className="notice" data-tone="failed" role="alert" style={{ margin: "0 14px 10px" }}>
          {err}
        </div>
      ) : null}
      <div className="table-wrap" style={{ padding: "0 4px 6px" }}>
        <table className="data" aria-label={`${p.name} models`}>
          <thead>
            <tr>
              <th>Model id</th>
              <th>Label</th>
              <th className="num">Context</th>
              <th className="num">Max out</th>
              <th>Can</th>
              <th className="num">In $/M</th>
              <th className="num">Out $/M</th>
              <th className="num">Cache read</th>
              <th className="num">Cache write</th>
            </tr>
          </thead>
          <tbody>
            {p.models.map((m) => (
              <tr key={m.id}>
                <td className="mono">{m.id}</td>
                <td>{m.label}</td>
                <td className="num">{m.contextWindow ? num(m.contextWindow) : "–"}</td>
                <td className="num">{m.maxOutputTokens ? num(m.maxOutputTokens) : "–"}</td>
                <td>
                  <span style={{ display: "inline-flex", gap: 4 }}>
                    {(["tools", "vision", "jsonSchema", "effort"] as const).map((c) => (
                      <Tag key={c} tone={m.capabilities[c] ? undefined : "failed"}>
                        {m.capabilities[c] ? "" : "no "}
                        {c === "jsonSchema" ? "JSON schema" : c}
                      </Tag>
                    ))}
                  </span>
                </td>
                {(["inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok"] as const).map((k) => (
                  <td key={k} className="num">
                    {m.pricing[k] === null ? <span title="No price: calls show without cost" style={{ color: "var(--saffron)" }}>none</span> : `$${m.pricing[k]}`}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function headersToText(h: Record<string, string>): string {
  return Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\n");
}
function textToHeaders(t: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of t.split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

const numOrNull = (v: string) => (v.trim() === "" ? null : Number(v));

function ProviderForm({ base, onDone }: { base: ProviderView | null; onDone: (changed: boolean) => void }) {
  const [name, setName] = useState(base?.name ?? "");
  const [kind, setKind] = useState<ProviderKind>(base?.kind ?? "openai_compatible");
  const [baseUrl, setBaseUrl] = useState(base?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const [headers, setHeaders] = useState(headersToText(base?.headers ?? {}));
  const [timeoutS, setTimeoutS] = useState(String((base?.timeoutMs ?? 60_000) / 1000));
  const [retries, setRetries] = useState(String(base?.maxRetries ?? 2));
  const [enabled, setEnabled] = useState(base?.enabled ?? true);
  const [models, setModels] = useState<ProviderModel[]>(base?.models.length ? base.models : [emptyModel()]);
  const [err, setErr] = useState<{ text: string; field?: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const setModel = (i: number, patch: Partial<ProviderModel>) => setModels((ms) => ms.map((m, k) => (k === i ? { ...m, ...patch } : m)));

  const submit = async () => {
    const input: ProviderInput = {
      name,
      kind,
      baseUrl,
      apiKey: removeKey ? "" : apiKey ? apiKey : undefined,
      headers: textToHeaders(headers),
      timeoutMs: Math.round(Number(timeoutS) * 1000) || 60_000,
      maxRetries: Number(retries) || 0,
      enabled,
      models: models.map((m) => ({ ...m, id: m.id.trim(), label: m.label.trim() || m.id.trim() })),
    };
    setSaving(true);
    try {
      if (base) await api.settings.updateProvider(base.id, input);
      else await api.settings.createProvider(input);
      onDone(true);
    } catch (e) {
      setErr({ text: errText(e), field: e instanceof ApiFailure ? e.field : undefined });
    } finally {
      setSaving(false);
    }
  };

  // The server names nested fields by path: "models.0.id" is a fault in the models table.
  const bad = (f: string) => (err?.field === f || err?.field?.startsWith(`${f}.`) ? true : undefined);
  return (
    <form
      className="provider"
      style={{ padding: 14, background: "var(--sheet-2)" }}
      aria-label={base ? `Edit ${base.name}` : "Add provider"}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h3 style={{ margin: "0 0 10px", fontSize: 13.5 }}>{base ? `Edit ${base.name}` : "Add a provider"}</h3>
      <div className="form-grid">
        <label className="field">
          <span>Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={bad("name")} required placeholder="OpenRouter" disabled={base?.builtin} />
        </label>
        <label className="field">
          <span>Speaks</span>
          <select className="select" value={kind} onChange={(e) => setKind(e.target.value as ProviderKind)} disabled={base?.builtin}>
            <option value="openai_compatible">OpenAI-compatible (OpenAI, OpenRouter, Groq, Ollama, vLLM…)</option>
            <option value="anthropic">Anthropic</option>
          </select>
        </label>
        <label className="field" style={{ gridColumn: "span 2" }}>
          <span>Base URL</span>
          <input className="input mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} aria-invalid={bad("baseUrl")} required placeholder="https://openrouter.ai/api/v1" disabled={base?.builtin} />
        </label>
        <label className="field">
          <span>API key {base?.hasKey ? <span className="muted">(stored, ends {base.keyHint})</span> : null}</span>
          <input className="input mono" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} disabled={removeKey || base?.builtin} placeholder={base?.builtin ? "from ANTHROPIC_API_KEY" : base?.hasKey ? "leave empty to keep it" : "sk-…"} />
          {base?.hasKey && !base.builtin ? (
            <label className="check">
              <input type="checkbox" checked={removeKey} onChange={(e) => setRemoveKey(e.target.checked)} /> remove the stored key
            </label>
          ) : null}
        </label>
        <label className="field">
          <span>Timeout, seconds</span>
          <input className="input mono" inputMode="numeric" value={timeoutS} onChange={(e) => setTimeoutS(e.target.value)} />
        </label>
        <label className="field">
          <span>Retries</span>
          <input className="input mono" inputMode="numeric" value={retries} onChange={(e) => setRetries(e.target.value)} />
        </label>
        <label className="field">
          <span>Extra headers, one per line</span>
          <textarea className="input mono" rows={2} value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder="HTTP-Referer: https://example.com" />
        </label>
        <label className="check" style={{ alignSelf: "end", paddingBottom: 6 }}>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> enabled
        </label>
      </div>
      <p className="muted" style={{ margin: "10px 0 6px" }}>
        The key is encrypted on the server and never sent back; only its last 4 characters show.
      </p>
      <div className="table-wrap">
        <table className="data" aria-label="Models of this provider">
          <thead>
            <tr>
              <th>Model id</th>
              <th>Label</th>
              <th>Context</th>
              <th>Max out</th>
              <th>Tools</th>
              <th>Vision</th>
              <th>JSON schema</th>
              <th>Effort</th>
              <th>In $/M</th>
              <th>Out $/M</th>
              <th>Read $/M</th>
              <th>Write $/M</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {models.map((m, i) => (
              <tr key={i}>
                <td><input className="input mono" style={{ width: 170 }} aria-label="Model id" aria-invalid={bad("models")} value={m.id} onChange={(e) => setModel(i, { id: e.target.value })} placeholder="openai/gpt-5.1" /></td>
                <td><input className="input" style={{ width: 120 }} aria-label="Label" value={m.label} onChange={(e) => setModel(i, { label: e.target.value })} /></td>
                <td><input className="input mono" style={{ width: 84 }} aria-label="Context window" value={m.contextWindow ?? ""} onChange={(e) => setModel(i, { contextWindow: numOrNull(e.target.value) })} /></td>
                <td><input className="input mono" style={{ width: 76 }} aria-label="Max output tokens" value={m.maxOutputTokens ?? ""} onChange={(e) => setModel(i, { maxOutputTokens: numOrNull(e.target.value) })} /></td>
                {(["tools", "vision", "jsonSchema", "effort"] as const).map((c) => (
                  <td key={c} style={{ textAlign: "center" }}>
                    <input type="checkbox" aria-label={c} checked={m.capabilities[c]} onChange={(e) => setModel(i, { capabilities: { ...m.capabilities, [c]: e.target.checked } })} />
                  </td>
                ))}
                {(["inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok"] as const).map((k) => (
                  <td key={k}><input className="input mono" style={{ width: 64 }} aria-label={k} value={m.pricing[k] ?? ""} onChange={(e) => setModel(i, { pricing: { ...m.pricing, [k]: numOrNull(e.target.value) } })} /></td>
                ))}
                <td>
                  <button type="button" className="btn small ghost" aria-label="Remove model" onClick={() => setModels((ms) => ms.filter((_, k) => k !== i))} disabled={models.length === 1}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center" }}>
        <button type="button" className="btn small" onClick={() => setModels((ms) => [...ms, emptyModel()])}>
          Add a model
        </button>
        {err ? (
          <span className="field-error" role="alert">
            {err.text}
          </span>
        ) : null}
        <span style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
          <button type="button" className="btn" onClick={() => onDone(false)}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? "Saving…" : base ? "Save provider" : "Add provider"}
          </button>
        </span>
      </div>
    </form>
  );
}

/* ---------------- limits ---------------- */

const LIMIT_FIELDS: Array<{ key: keyof AgentLimits; label: string; hint: string }> = [
  { key: "maxHelpers", label: "Helpers at once", hint: "1 to 4; each is a browser tab" },
  { key: "helperCeilingSeconds", label: "Helper ceiling, seconds", hint: "safety net; a helper stops sooner once nothing changes for a minute" },
  { key: "helperMaxTurns", label: "Helper turns", hint: "model calls per helper" },
  { key: "helperMaxRounds", label: "Helper rounds", hint: "times the lead may send helpers per task" },
  { key: "seekMaxMoves", label: "Seek moves", hint: "moves before seek gives up" },
];

function Limits({ settings, onSaved }: { settings: ModelSettings; onSaved: (s: ModelSettings) => void }) {
  const [draft, setDraft] = useState<Record<keyof AgentLimits, string>>(() => Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, String(settings.limits[f.key])])) as Record<keyof AgentLimits, string>);
  const [msg, setMsg] = useState<{ tone: "done" | "failed"; text: string; field?: string } | null>(null);
  const save = async () => {
    try {
      const limits = Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, Number(draft[f.key])])) as unknown as AgentLimits;
      onSaved(await api.settings.putLimits(limits));
      setMsg({ tone: "done", text: "Saved. New helpers and seeks use these limits." });
    } catch (e) {
      setMsg({ tone: "failed", text: errText(e), field: e instanceof ApiFailure ? e.field : undefined });
    }
  };
  return (
    <Sheet title="Limits" aside={<button className="btn small primary" onClick={save}>Save limits</button>}>
      <div className="form-grid">
        {LIMIT_FIELDS.map((f) => (
          <label className="field" key={f.key}>
            <span>{f.label}</span>
            <input className="input mono" inputMode="numeric" value={draft[f.key]} aria-invalid={msg?.field === f.key ? true : undefined} onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))} />
            <span className="muted" style={{ fontSize: 11.5 }}>{f.hint}</span>
          </label>
        ))}
      </div>
      {msg ? (
        <div className="notice" data-tone={msg.tone} role="status" style={{ marginTop: 10 }}>
          {msg.text}
        </div>
      ) : null}
    </Sheet>
  );
}

/* ---------------- time zone ---------------- */

const ZONES = Intl.supportedValuesOf("timeZone");
const BROWSER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function TimeZone({ settings, onSaved }: { settings: ModelSettings; onSaved: (s: ModelSettings) => void }) {
  const [draft, setDraft] = useState(settings.timeZone);
  const [msg, setMsg] = useState<{ tone: "done" | "failed"; text: string } | null>(null);
  const save = async () => {
    try {
      const saved = await api.settings.putTimeZone(draft);
      onSaved(saved);
      setDraft(saved.timeZone);
      setMsg({ tone: "done", text: `Saved. "Today" is the date in ${saved.timeZone} from the next turn.` });
    } catch (e) {
      setMsg({ tone: "failed", text: errText(e) });
    }
  };
  return (
    <Sheet title="Time zone" aside={<button className="btn small primary" onClick={save}>Save time zone</button>}>
      <label className="field">
        <span>Your time zone</span>
        <input className="input mono" list="time-zones" value={draft} aria-invalid={msg?.tone === "failed" ? true : undefined} onChange={(e) => setDraft(e.target.value)} />
        <datalist id="time-zones">
          {ZONES.map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
        <span className="muted" style={{ fontSize: 11.5 }}>
          The agent and its finish check take today's date from this zone. This browser is in {BROWSER_ZONE}.
        </span>
      </label>
      {msg ? (
        <div className="notice" data-tone={msg.tone} role="status" style={{ marginTop: 10 }}>
          {msg.text}
        </div>
      ) : null}
    </Sheet>
  );
}
