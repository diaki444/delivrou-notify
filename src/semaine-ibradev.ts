/**
 * Semaine IbraDev : un seul bouton programme toute la semaine sur Facebook et TikTok.
 *
 * Le PC qui fabrique les videos depose les fichiers sous media/ibradev/... et le plan
 * data/ibradev-semaine.json (voir PlanSemaine). Ce module lit le plan et programme chaque
 * post via Zernio, avec les comptes (et la cle Zernio) d'IbraDev, a l'heure de Bruxelles.
 * Rien n'est publie sans que le bouton soit appuye (ou l'appel machine fait).
 */
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { programmer, verifierDemande, type DemandeProgrammation, type Reseau, type ResultatReseau } from "./zernio-publish.js";

const AUTH_DIR = process.env.WHATSAPP_AUTH_DIR || path.join(process.cwd(), "auth_info");
const QG_DIR = path.join(AUTH_DIR, "qg");
const PLAN = path.join(QG_DIR, "data", "ibradev-semaine.json");
const ETAT = path.join(QG_DIR, "data", "ibradev-semaine-etat.json");

export interface PostSemaine {
  /** Identifiant stable (ex. 2026-12-10-fura-13h) : reprogrammer remplace l'ancien. */
  id: string;
  titre: string;
  date: string; // AAAA-MM-JJ, heure de Bruxelles
  heure: string; // HH:MM
  /** fb = publication Facebook, tt = TikTok, story = story Facebook. */
  reseaux: Reseau[];
  /** Un fichier (video ou image), ou plusieurs images pour un carrousel. */
  fichier?: string;
  fichiers?: string[];
  /** Fichier de la story Facebook s'il differe (image 9:16). */
  fichierStory?: string;
  facebook?: string;
  tiktok?: string;
}
export interface PlanSemaine { semaine: string; posts: PostSemaine[] }
interface EtatPost { quand: number; resultats: ResultatReseau[] }

function lirePlan(): PlanSemaine | null {
  try { return JSON.parse(fs.readFileSync(PLAN, "utf8")) as PlanSemaine; } catch { return null; }
}
function lireEtat(): Record<string, EtatPost> {
  try { return JSON.parse(fs.readFileSync(ETAT, "utf8")) as Record<string, EtatPost>; } catch { return {}; }
}
function ecrireEtat(e: Record<string, EtatPost>) {
  fs.mkdirSync(path.dirname(ETAT), { recursive: true });
  fs.writeFileSync(ETAT + ".tmp", JSON.stringify(e));
  fs.renameSync(ETAT + ".tmp", ETAT);
}

function demandes(p: PostSemaine): DemandeProgrammation[] {
  const base = { id: "ibradev-" + p.id, date: p.date, heure: p.heure, facebook: p.facebook ?? "", tiktok: p.tiktok ?? "", tiktokMode: "direct" as const, marque: "ibradev" as const };
  const type = /\.mp4$/i.test(p.fichier ?? "") ? ("video" as const) : ("image" as const);
  const out: DemandeProgrammation[] = [];
  const principaux = p.reseaux.filter((r) => r !== "story");
  if (principaux.length) out.push({ ...base, reseaux: principaux, type, facebookFile: p.fichier ?? null, tiktokFile: p.fichier ?? null, fichiers: p.fichiers });
  if (p.reseaux.includes("story")) {
    const f = p.fichierStory ?? p.fichier ?? p.fichiers?.[0] ?? null;
    out.push({ ...base, reseaux: ["story"], type: /\.mp4$/i.test(f ?? "") ? "video" : "image", facebookFile: f, tiktokFile: null });
  }
  return out;
}

let enCours = false;
/** Programme tous les posts du plan qui ne sont pas deja programmes avec succes (ou tous si force). */
export async function programmerSemaine(force = false): Promise<{ ok: boolean; erreur?: string; programmes: number; echecs: Array<{ id: string; erreur: string }> }> {
  if (enCours) return { ok: false, erreur: "Une programmation est déjà en cours.", programmes: 0, echecs: [] };
  const plan = lirePlan();
  if (!plan?.posts?.length) return { ok: false, erreur: "Aucun plan IbraDev déposé pour cette semaine.", programmes: 0, echecs: [] };
  enCours = true;
  const etat = lireEtat();
  let programmes = 0;
  const echecs: Array<{ id: string; erreur: string }> = [];
  try {
    for (const p of plan.posts) {
      const deja = etat[p.id];
      if (!force && deja && deja.resultats.length && deja.resultats.every((r) => r.ok)) continue;
      const resultats: ResultatReseau[] = [];
      for (const d of demandes(p)) {
        const err = verifierDemande(d);
        if (err) { for (const r of d.reseaux) resultats.push({ reseau: r, ok: false, erreur: err }); continue; }
        resultats.push(...(await programmer(d)));
      }
      etat[p.id] = { quand: Date.now(), resultats };
      ecrireEtat(etat);
      if (resultats.every((r) => r.ok)) programmes++;
      else echecs.push({ id: p.id, erreur: resultats.filter((r) => !r.ok).map((r) => `${r.reseau} : ${r.erreur}`).join(" · ") });
    }
  } finally { enCours = false; }
  return { ok: echecs.length === 0, programmes, echecs };
}

function vue() {
  const plan = lirePlan(), etat = lireEtat();
  return {
    ok: true,
    semaine: plan?.semaine ?? null,
    enCours,
    posts: (plan?.posts ?? []).map((p) => ({ ...p, etat: etat[p.id] ?? null })),
  };
}

/** Routes du QG (session connectee) : /qg/api/ibradev-semaine */
export const semaineIbradevRouter = express.Router();
semaineIbradevRouter.get("/", (_req: Request, res: Response) => { res.set("Cache-Control", "no-store"); res.json(vue()); });
semaineIbradevRouter.post("/programmer", express.json(), async (req: Request, res: Response) => {
  res.json(await programmerSemaine(Boolean((req.body as Record<string, unknown>)?.force)));
});

/** Routes machine (cle NOTIFY_SECRET) : le PC peut programmer juste apres avoir depose la semaine. */
export const semaineIbradevMachineRouter = express.Router();
semaineIbradevMachineRouter.get("/", (_req: Request, res: Response) => res.json(vue()));
semaineIbradevMachineRouter.post("/programmer", express.json(), async (req: Request, res: Response) => {
  res.json(await programmerSemaine(Boolean((req.body as Record<string, unknown>)?.force)));
});
