/**
 * Client minimal de l'API Zernio (https://zernio.com), utilise pour recuperer
 * les statistiques des comptes sociaux de Delivrou (page Facebook, compte
 * TikTok) sans avoir a creer et faire valider une application Meta ou TikTok.
 *
 * Necessite ZERNIO_API_KEY. Sans cle, toutes les fonctions renvoient
 * ok:false sans jamais faire planter le reste du service.
 *
 * Les chemins exacts de l'API n'etant pas publies sur une page accessible
 * sans compte, chaque appel essaie plusieurs chemins connus (releves dans
 * les SDK generes Go et Rust) et retient celui qui repond. Le chemin qui a
 * marche est memorise pour la duree du process, donc un seul appel est
 * "gaspille" au premier passage. `probe()` sert a verifier tout ca depuis le
 * tableau de bord, sans acces SSH.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const API_KEY = process.env.ZERNIO_API_KEY;
/** Cle d'un second compte Zernio reserve a IbraDev (facultatif). Sans elle, IbraDev partage le compte Delivrou. */
const API_KEY_IBRADEV = process.env.ZERNIO_API_KEY_IBRADEV;
const marqueCourante = new AsyncLocalStorage<"delivrou" | "ibradev">();
/** Cle a utiliser pour l'appel en cours : celle d'IbraDev dans un appel IbraDev, sinon celle de Delivrou. */
const cle = () => (marqueCourante.getStore() === "ibradev" && API_KEY_IBRADEV ? API_KEY_IBRADEV : API_KEY);
const BASES = (process.env.ZERNIO_BASE_URL || "https://api.zernio.com,https://zernio.com/api").split(",").map((s) => s.trim()).filter(Boolean);
const TIMEOUT_MS = Number(process.env.ZERNIO_TIMEOUT_MS || 15000);

export function isZernioConfigured(): boolean {
  return Boolean(API_KEY);
}

export type ZernioResult<T> = { ok: true; data: T; via: string } | { ok: false; error: string; status?: number };

/** Chemin qui a repondu pour un usage donne, memorise pour eviter de re-essayer a chaque fois. */
const resolved = new Map<string, string>();

async function fetchJson(url: string, query?: Record<string, string>): Promise<{ status: number; body: unknown; text: string }> {
  const u = new URL(url);
  if (query) for (const [k, v] of Object.entries(query)) if (v) u.searchParams.set(k, v);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(u.toString(), {
      headers: { Authorization: `Bearer ${cle()}`, Accept: "application/json" },
      signal: ctrl.signal,
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, text };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Essaie chaque base x chaque chemin candidat jusqu'a une reponse 200 avec du
 * JSON. `key` identifie l'usage (accounts, follower-stats...) pour memoriser
 * le chemin gagnant.
 */
async function tryPaths<T>(key: string, paths: string[], query?: Record<string, string>): Promise<ZernioResult<T>> {
  if (!cle()) return { ok: false, error: "ZERNIO_API_KEY non configuree sur le serveur." };

  const known = resolved.get(key);
  const candidates: string[] = [];
  if (known) candidates.push(known);
  for (const base of BASES) for (const p of paths) {
    const full = base.replace(/\/+$/, "") + p;
    if (full !== known) candidates.push(full);
  }

  let lastStatus: number | undefined;
  let lastError = "Aucun chemin Zernio n'a repondu.";
  for (const url of candidates) {
    try {
      const { status, body, text } = await fetchJson(url, query);
      if (status === 200 && body !== null) {
        resolved.set(key, url);
        return { ok: true, data: body as T, via: url };
      }
      if (status === 401 || status === 403) {
        // La cle est refusee : inutile d'essayer les autres chemins.
        return { ok: false, error: `Cle Zernio refusee (HTTP ${status}). Verifiez ZERNIO_API_KEY.`, status };
      }
      lastStatus = status;
      lastError = `HTTP ${status} sur ${url}${text ? ` : ${text.slice(0, 160)}` : ""}`;
    } catch (err) {
      lastError = `${url} : ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { ok: false, error: lastError, status: lastStatus };
}

export interface ZernioAccount {
  id: string;
  platform?: string;
  name?: string;
  username?: string;
  [k: string]: unknown;
}

/** Liste les comptes sociaux connectes dans Zernio, avec leur identifiant. */
export async function listAccounts(): Promise<ZernioResult<ZernioAccount[]>> {
  const r = await tryPaths<unknown>("accounts", ["/v1/accounts", "/accounts"]);
  if (!r.ok) return r;
  // La reponse peut etre un tableau nu, ou enveloppee dans {data|accounts|results}.
  const raw = r.data as Record<string, unknown> | unknown[];
  const arr = Array.isArray(raw)
    ? raw
    : (["data", "accounts", "results", "items"] as const).map((k) => (raw as Record<string, unknown>)[k]).find(Array.isArray);
  if (!Array.isArray(arr)) return { ok: false, error: `Reponse inattendue (pas de liste de comptes) depuis ${r.via}.` };
  // Zernio nomme l'identifiant `_id` (style MongoDB). On expose aussi `id`
  // pour que le reste du code n'ait pas a connaitre ce detail.
  const normalised = (arr as Record<string, unknown>[]).map((a) => ({
    ...a,
    id: String(a.id ?? a._id ?? ""),
  })) as ZernioAccount[];
  return { ok: true, data: normalised, via: r.via };
}

/** Statistiques d'abonnes pour un compte (ou tous si accountId omis). */
export async function followerStats(accountId?: string, start?: string, end?: string): Promise<ZernioResult<unknown>> {
  const q: Record<string, string> = {};
  if (accountId) q.accountId = accountId;
  if (start) q.start = start;
  if (end) q.end = end;
  return tryPaths("follower-stats", ["/v1/accounts/follower-stats", "/accounts/follower-stats"], q);
}

/** Metriques quotidiennes agregees (portee, impressions, engagement). */
export async function dailyMetrics(accountId?: string, start?: string, end?: string): Promise<ZernioResult<unknown>> {
  const q: Record<string, string> = {};
  if (accountId) q.accountId = accountId;
  if (start) q.start = start;
  if (end) q.end = end;
  return tryPaths("daily-metrics", ["/v1/analytics/daily-metrics", "/analytics/daily-metrics"], q);
}

/** Analytics au niveau d'un compte, sur une periode. */
export async function accountAnalytics(accountId: string, start?: string, end?: string): Promise<ZernioResult<unknown>> {
  const q: Record<string, string> = {};
  if (start) q.start = start;
  if (end) q.end = end;
  return tryPaths(`account-analytics`, [`/v1/analytics/account/${encodeURIComponent(accountId)}`, `/analytics/account/${encodeURIComponent(accountId)}`], q);
}

/** Insights specifiques a une page Facebook. */
export async function facebookPageInsights(accountId: string, start?: string, end?: string): Promise<ZernioResult<unknown>> {
  const q: Record<string, string> = { accountId };
  if (start) q.start = start;
  if (end) q.end = end;
  return tryPaths("facebook-insights", ["/v1/analytics/facebook/page-insights", "/analytics/facebook/page-insights"], q);
}

/** Insights specifiques a un compte TikTok. */
export async function tiktokAccountInsights(accountId: string, start?: string, end?: string): Promise<ZernioResult<unknown>> {
  const q: Record<string, string> = { accountId };
  if (start) q.start = start;
  if (end) q.end = end;
  return tryPaths("tiktok-insights", ["/v1/analytics/tiktok/account-insights", "/analytics/tiktok/account-insights"], q);
}

/**
 * Diagnostic : teste chaque endpoint et renvoie ce qui marche, avec un
 * extrait de la reponse. Permet de corriger les chemins sans acces SSH.
 * N'expose jamais la cle.
 */
export async function probe(): Promise<Record<string, unknown>> {
  if (!API_KEY) return { configured: false, hint: "Ajoutez ZERNIO_API_KEY dans les variables d'environnement, puis redemarrez le service." };

  const out: Record<string, unknown> = { configured: true, bases: BASES };
  const accounts = await listAccounts();
  out.accounts = accounts.ok
    ? { ok: true, via: accounts.via, count: accounts.data.length, sample: accounts.data.slice(0, 4) }
    : { ok: false, error: accounts.error };

  const firstId = accounts.ok ? String(accounts.data[0]?.id ?? "") : "";
  const end = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - 29 * 86400_000).toISOString().slice(0, 10);

  const checks: Array<[string, Promise<ZernioResult<unknown>>]> = [
    ["followerStats", followerStats(firstId || undefined, start, end)],
    ["dailyMetrics", dailyMetrics(firstId || undefined, start, end)],
  ];
  if (firstId) {
    checks.push(["accountAnalytics", accountAnalytics(firstId, start, end)]);
    const platform = String((accounts.ok && accounts.data[0]?.platform) || "").toLowerCase();
    if (platform.includes("facebook")) checks.push(["facebookPageInsights", facebookPageInsights(firstId, start, end)]);
    if (platform.includes("tiktok")) checks.push(["tiktokAccountInsights", tiktokAccountInsights(firstId, start, end)]);
  }

  for (const [name, p] of checks) {
    const r = await p;
    out[name] = r.ok ? { ok: true, via: r.via, sample: JSON.stringify(r.data).slice(0, 700) } : { ok: false, error: r.error };
  }
  return out;
}

/** Base qui a repondu a une ecriture, memorisee pour la duree du process. */
let writeBase: string | null = null;

/**
 * Appel generique (POST/GET) vers l'API Zernio. Essaie chaque base connue et
 * ne passe a la suivante que sur un 404 ou une erreur reseau : toute autre
 * reponse (400, 409, 422...) est definitive et renvoyee telle quelle, pour
 * ne jamais envoyer deux fois une ecriture.
 */
export async function zernioRequest<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, headers?: Record<string, string>): Promise<ZernioResult<T>> {
  if (!cle()) return { ok: false, error: "ZERNIO_API_KEY non configuree sur le serveur." };
  const bases = writeBase ? [writeBase, ...BASES.filter((b) => b !== writeBase)] : BASES;
  let lastError = "Aucune base Zernio n'a repondu.";
  for (const base of bases) {
    const url = base.replace(/\/+$/, "") + path;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(TIMEOUT_MS, 60000));
    try {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${cle()}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (res.status === 404) {
        lastError = `HTTP 404 sur ${url}`;
        continue;
      }
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      if (res.ok) {
        writeBase = base;
        return { ok: true, data: parsed as T, via: url };
      }
      const msg = parsed && typeof parsed === "object" && "error" in parsed ? String((parsed as Record<string, unknown>).error) : text.slice(0, 200);
      return { ok: false, error: `Zernio a refuse (HTTP ${res.status}) : ${msg}`, status: res.status };
    } catch (err) {
      lastError = `${url} : ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, error: lastError };
}

// ───────────── Marques : un meme compte Zernio sert Delivrou et IbraDev ─────────────

export type Marque = "delivrou" | "ibradev";
export const MARQUES: Marque[] = ["delivrou", "ibradev"];
export const asMarque = (v: unknown): Marque => (v === "ibradev" ? "ibradev" : "delivrou");

/** Motif qui reconnait un compte IbraDev (nom du profil Zernio, nom ou pseudo du compte). */
const MOTIF_IBRADEV = process.env.ZERNIO_MOTIF_IBRADEV ? new RegExp(process.env.ZERNIO_MOTIF_IBRADEV, "i") : /ibra[\s._-]?dev/i;

let nomsProfils: { t: number; m: Map<string, string> } | null = null;
async function profils(): Promise<Map<string, string>> {
  if (nomsProfils && Date.now() - nomsProfils.t < 10 * 60_000) return nomsProfils.m;
  const m = new Map<string, string>();
  const r = await zernioRequest<{ profiles?: Array<{ _id?: string; id?: string; name?: string }> }>("GET", "/v1/profiles");
  if (r.ok) for (const p of r.data?.profiles ?? []) m.set(String(p._id ?? p.id ?? ""), String(p.name ?? ""));
  nomsProfils = { t: Date.now(), m };
  return m;
}

/** Identifiant du profil Zernio d'un compte (champ texte ou objet peuple). */
export function profilDe(a: ZernioAccount): string {
  const p = (a as Record<string, unknown>).profileId;
  if (typeof p === "string") return p;
  if (p && typeof p === "object") { const o = p as Record<string, unknown>; return String(o._id ?? o.id ?? ""); }
  return "";
}

/** A quelle marque appartient un compte : IbraDev si son profil ou son nom contient « ibradev » (ou ibra-dev, ibra dev), sinon Delivrou. */
export async function marqueDe(a: ZernioAccount): Promise<Marque> {
  const p = (a as Record<string, unknown>).profileId;
  const nomProfil = p && typeof p === "object" ? String((p as Record<string, unknown>).name ?? "") : (await profils()).get(profilDe(a)) ?? "";
  const textes = [nomProfil, a.name, a.username, (a as Record<string, unknown>).displayName].map((x) => String(x ?? ""));
  return textes.some((x) => MOTIF_IBRADEV.test(x)) ? "ibradev" : "delivrou";
}

/** Vrai si IbraDev a son propre compte Zernio (ZERNIO_API_KEY_IBRADEV). */
export const zernioSepare = () => Boolean(API_KEY_IBRADEV);

/** Execute fn avec la cle Zernio de la marque (utile seulement si IbraDev a son propre compte Zernio). */
/** Projet du QG pour la requete en cours (Delivrou si rien n'est precise). */
export const marqueActive = (): Marque => marqueCourante.getStore() ?? "delivrou";

/** Middleware : le QG envoie l'en-tete x-qg-projet ; toute la requete utilise alors la cle Zernio de ce projet. */
export function projetMiddleware(req: { header(n: string): string | undefined }, _res: unknown, next: () => void): void {
  marqueCourante.run(asMarque(req.header("x-qg-projet")), next);
}

export function avecMarque<T>(marque: Marque, fn: () => Promise<T>): Promise<T> {
  return marqueCourante.run(marque, fn);
}

/** Comptes actifs d'une marque, eventuellement pour une seule plateforme. */
export async function comptesDeMarque(marque: Marque, plateforme?: string): Promise<ZernioResult<ZernioAccount[]>> {
  // Deux comptes Zernio : chaque cle ne voit que les comptes de sa marque, pas besoin de trier par nom.
  if (zernioSepare()) {
    const r = await avecMarque(marque, () => listAccounts());
    if (!r.ok) return r;
    return { ok: true, data: r.data.filter((a) => a.isActive !== false && (!plateforme || String(a.platform ?? "").toLowerCase() === plateforme)), via: r.via };
  }
  const r = await listAccounts();
  if (!r.ok) return r;
  const out: ZernioAccount[] = [];
  for (const a of r.data) {
    if (a.isActive === false) continue;
    if (plateforme && String(a.platform ?? "").toLowerCase() !== plateforme) continue;
    if ((await marqueDe(a)) === marque) out.push(a);
  }
  return { ok: true, data: out, via: r.via };
}
