/**
 * Pilote IbraDev : repond seul aux commentaires Facebook/TikTok des publications IbraDev.
 *
 * Toutes les 10 minutes, avec la cle Zernio d'IbraDev :
 *  - lit les commentaires recents sans reponse de notre part ;
 *  - laisse de cote ceux qui contiennent un mot-cle actif (Zernio y repond deja) ;
 *  - demande a Gemini une reponse courte qui suit les regles IbraDev, ou de l'ignorer (spam, insulte) ;
 *  - publie la reponse sous le commentaire, une seule fois par commentaire ;
 *  - previent Ibrahima sur son telephone quand quelqu'un semble vouloir une app.
 * Garde-fous : 20 reponses par heure au plus, commentaires de moins de 3 jours, coupure depuis le QG.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { avecMarque, zernioRequest, zernioSepare } from "./zernio.js";
import { lireCommentaires, type CommentaireQg } from "./qg-commentaires.js";
import { askGeminiBrut, isGeminiConfigured } from "./gemini.js";
import { notifier } from "./notifications.js";
import { motsClesActifs, regleDe } from "./declencheurs.js";

const AUTH_DIR = process.env.WHATSAPP_AUTH_DIR || path.join(process.cwd(), "auth_info");
const FICHIER = path.join(AUTH_DIR, "qg", "pilote-ibradev.json");
const PERIODE_MS = Number(process.env.PILOTE_IBRADEV_MS || 10 * 60_000);
const MAX_PAR_HEURE = Number(process.env.PILOTE_IBRADEV_PAR_HEURE || 20);
const AGE_MAX_MS = 3 * 24 * 3600_000;
const WHATSAPP = "+32 467 82 99 91";

/** Les apps d'IbraDev, pour que l'IA reponde juste et donne le bon lien. */
const APPS = [
  { nom: "Fura", quoi: "app pharmacie : pharmacie de garde, stock en direct, réservation payée par Mobile Money", lien: "https://ibra-dev.com/apps" },
  { nom: "Kalan", quoi: "app école : arrivée à l'école, bus, notes, frais payés par Mobile Money", lien: "https://ibra-dev.com/apps" },
  { nom: "Woto", quoi: "app moto-taxi : le client voit sa moto arriver en direct et paie par Mobile Money", lien: "https://ibra-dev.com/apps" },
  { nom: "Wali", quoi: "assistant WhatsApp : répond aux clients 24 h/24, prend la commande et encaisse", lien: "https://ibra-dev.com/apps/wali" },
  { nom: "Natt", quoi: "app tontine : cotisations, relances et tour de chacun, sans cahier", lien: "https://ibra-dev.com/apps/natt" },
  { nom: "Kora", quoi: "app restaurant : menu en photos, commande en 3 touches, livreur suivi en direct", lien: "https://ibra-dev.com/apps/kora" },
  { nom: "Kalia", quoi: "app salon de coiffure : la cliente choisit la coiffeuse et l'heure, paie l'acompte", lien: "https://ibra-dev.com/apps/kalia" },
  { nom: "Sugu", quoi: "app boutique : catalogue, paiement Mobile Money et livraison", lien: "https://ibra-dev.com/apps/sugu" },
  { nom: "Doni", quoi: "app portefeuille : envoyer, recevoir, payer par QR, carte virtuelle", lien: "https://ibra-dev.com/apps/doni" },
];

const REGLES = `Tu réponds au nom d'IbraDev (Ibrahima, développeur guinéen) sous ses vidéos Facebook et TikTok.
IbraDev crée des applications sur mesure pour les commerces d'Afrique de l'Ouest. Ses apps de démonstration :
${APPS.map((a) => `- ${a.nom} : ${a.quoi} (${a.lien})`).join("\n")}
Tout le catalogue : https://ibra-dev.com/apps. Pour discuter d'un projet : WhatsApp ${WHATSAPP}.
RÈGLES STRICTES :
- Français simple et chaleureux, tutoiement, 1 à 2 phrases, 220 caractères au plus, 1 emoji au plus.
- Ne jamais inventer de prix, de délai, de chiffre, de client ou de fonction qui n'est pas listée plus haut.
  Si on demande le prix : « ça dépend de ce qu'il te faut », et inviter sur WhatsApp.
- Si la personne veut une app ou demande comment l'avoir : donner le lien de l'app concernée ou le WhatsApp.
- Un compliment : remercier simplement, sans lien.
- Rien de religieux, politique ou ethnique ; pas de polémique ; tout doit rester halal.
- Ignorer (ne pas répondre) : spam, insulte, arnaque, message incompréhensible, ou commentaire qui n'appelle aucune réponse.`;

interface Entree { t: number; commentId: string; auteur: string; message: string; reponse: string; statut: "envoye" | "ignore" | "echec"; prospect: boolean; plateforme: string; erreur?: string }
interface Etat { rapportDu?: string; actif: boolean; traites: Record<string, number>; heures: number[]; journal: Entree[]; dernierPassage: number | null; derniereErreur: string | null }
let etat: Etat = { actif: true, traites: {}, heures: [], journal: [], dernierPassage: null, derniereErreur: null };
try { etat = { ...etat, ...JSON.parse(fs.readFileSync(FICHIER, "utf8")) }; } catch { /* premier demarrage */ }
function sauver() {
  const limite = Date.now() - 2 * AGE_MAX_MS;
  for (const k of Object.keys(etat.traites)) if (etat.traites[k] < limite) delete etat.traites[k];
  etat.journal = etat.journal.slice(-150);
  fs.mkdirSync(path.dirname(FICHIER), { recursive: true });
  fs.writeFileSync(FICHIER + ".tmp", JSON.stringify(etat));
  fs.renameSync(FICHIER + ".tmp", FICHIER);
}

export const piloteDisponible = () => zernioSepare() && isGeminiConfigured();

export async function decider(c: Pick<CommentaireQg, "postTitre" | "plateforme" | "auteur" | "message">): Promise<{ ignorer: boolean; reponse: string; prospect: boolean } | { erreur: string }> {
  const r = await askGeminiBrut(`${REGLES}

Publication : « ${c.postTitre} » (${c.plateforme}).
Commentaire de ${c.auteur} : « ${c.message.slice(0, 500)} »

Réponds uniquement en JSON : {"ignorer": true|false, "reponse": "texte de la réponse", "prospect": true|false}
"prospect" = la personne semble vouloir une app ou un devis.`);
  if (!r.ok || !r.text) return { erreur: r.error || "Gemini n'a rien répondu." };
  try {
    const j = JSON.parse(r.text.replace(/^```(?:json)?|```$/g, "").trim()) as Record<string, unknown>;
    const reponse = String(j.reponse ?? "").trim().slice(0, 300);
    return { ignorer: Boolean(j.ignorer) || !reponse, reponse, prospect: Boolean(j.prospect) };
  } catch { return { erreur: "Réponse de Gemini illisible." }; }
}

/** Sans dire de prix ni de delai : derniere verification avant d'envoyer. */
function sure(texte: string): boolean {
  return !/\d+\s*(gnf|fg|francs?|€|euros?|\$|fcfa|cfa|jours?|semaines?|mois)\b/i.test(texte);
}

let enCours = false;
export async function passage(): Promise<{ envoyes: number; ignores: number; erreur?: string }> {
  if (enCours || !etat.actif || !piloteDisponible()) return { envoyes: 0, ignores: 0 };
  enCours = true;
  let envoyes = 0, ignores = 0;
  try {
    const r = await avecMarque("ibradev", () => lireCommentaires());
    etat.dernierPassage = Date.now();
    if (!r.ok) { etat.derniereErreur = r.error; return { envoyes, ignores, erreur: r.error }; }
    etat.derniereErreur = r.avertissements[0] ?? null;
    const mots = motsClesActifs("ibradev");
    const maintenant = Date.now();
    for (const c of r.commentaires) {
      if (c.repondu || etat.traites[c.commentId]) continue;
      if (c.date && maintenant - Date.parse(c.date) > AGE_MAX_MS) continue;
      etat.heures = etat.heures.filter((h) => maintenant - h < 3600_000);
      if (mots(c.message)) {
        // Facebook : Zernio envoie le message privé et la réponse. TikTok (compte non Business) : Zernio ne voit pas
        // le commentaire à temps, donc le pilote publie lui-même la réponse publique du mot-clé.
        const regle = c.plateforme === "tiktok" ? regleDe("ibradev", c.message) : null;
        if (!regle || !regle.tiktok || !regle.reponsePublique) { etat.traites[c.commentId] = maintenant; continue; }
        if (etat.heures.length >= MAX_PAR_HEURE) break;
        etat.traites[c.commentId] = maintenant;
        const texte = regle.reponsePublique.slice(0, 300);
        const cle = crypto.createHash("sha1").update(JSON.stringify([c.postId, c.commentId, texte])).digest("hex");
        const x = await avecMarque("ibradev", () => zernioRequest("POST", `/v1/inbox/comments/${encodeURIComponent(c.postId)}`, { accountId: c.accountId, message: texte, commentId: c.commentId }, { "Idempotency-Key": cle }));
        etat.heures.push(Date.now());
        if (x.ok) envoyes++;
        etat.journal.push({ t: Date.now(), commentId: c.commentId, auteur: c.auteur, message: c.message.slice(0, 200), plateforme: c.plateforme, reponse: `[${regle.nom}] ${texte}`, statut: x.ok ? "envoye" : "echec", prospect: true, erreur: x.ok ? undefined : x.error });
        notifier("commentaire", `Mot-clé ${regle.nom} sur TikTok · ${c.auteur}`, "Réponse avec le lien de démo envoyée.", "/qg#ibradev");
        sauver();
        continue;
      }
      if (etat.heures.length >= MAX_PAR_HEURE) break;
      const d = await decider(c);
      const base = { t: Date.now(), commentId: c.commentId, auteur: c.auteur, message: c.message.slice(0, 200), plateforme: c.plateforme };
      if ("erreur" in d) { etat.journal.push({ ...base, reponse: "", statut: "echec", prospect: false, erreur: d.erreur }); continue; } // on reessaiera
      etat.traites[c.commentId] = maintenant;
      if (d.ignorer || !sure(d.reponse)) {
        ignores++;
        etat.journal.push({ ...base, reponse: d.reponse, statut: "ignore", prospect: d.prospect });
      } else {
        const cle = crypto.createHash("sha1").update(JSON.stringify([c.postId, c.commentId, d.reponse])).digest("hex");
        const x = await avecMarque("ibradev", () => zernioRequest("POST", `/v1/inbox/comments/${encodeURIComponent(c.postId)}`, { accountId: c.accountId, message: d.reponse, commentId: c.commentId }, { "Idempotency-Key": cle }));
        etat.heures.push(Date.now());
        if (x.ok) envoyes++;
        etat.journal.push({ ...base, reponse: d.reponse, statut: x.ok ? "envoye" : "echec", prospect: d.prospect, erreur: x.ok ? undefined : x.error });
      }
      if (d.prospect) notifier("commentaire", `Client IbraDev possible · ${c.auteur}`, `« ${c.message.slice(0, 100)} » — ${c.plateforme}`, "/qg#ibradev");
      sauver();
    }
    return { envoyes, ignores };
  } finally {
    enCours = false;
    sauver();
  }
}

/** Rapport du soir (20 h a Bruxelles) : reponses, clients possibles, posts programmes en echec. */
function rapportDuSoir() {
  const ici = new Intl.DateTimeFormat("fr-CA", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const v = (t: string) => ici.find((p) => p.type === t)?.value ?? "";
  const jour = `${v("year")}-${v("month")}-${v("day")}`;
  if (Number(v("hour")) < 20 || etat.rapportDu === jour) return;
  etat.rapportDu = jour;
  sauver();
  const depuis = Date.now() - 24 * 3600_000;
  const j = etat.journal.filter((e) => e.t > depuis);
  const prospects = j.filter((e) => e.prospect).map((e) => e.auteur);
  let echecsPosts = 0;
  try {
    const e = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, "qg", "data", "ibradev-semaine-etat.json"), "utf8")) as Record<string, { resultats: Array<{ ok: boolean }> }>;
    echecsPosts = Object.values(e).filter((x) => x.resultats.some((r) => !r.ok)).length;
  } catch { /* pas encore de semaine */ }
  const corps = `${j.filter((e) => e.statut === "envoye").length} réponse(s) aux commentaires · ${prospects.length} client(s) possible(s)${prospects.length ? " : " + prospects.slice(0, 3).join(", ") : ""}${echecsPosts ? ` · ${echecsPosts} post(s) en échec à reprogrammer` : ""}`;
  notifier("commentaire", "IbraDev aujourd'hui", corps, "/qg#ibradev");
}

export function demarrerPiloteIbradev() {
  if (!piloteDisponible()) {
    console.log("[pilote-ibradev] en veille : il faut ZERNIO_API_KEY_IBRADEV et GEMINI_API_KEY.");
    return;
  }
  console.log(`[pilote-ibradev] reponses automatiques toutes les ${Math.round(PERIODE_MS / 60000)} min.`);
  setTimeout(() => void passage().catch((e) => console.error("[pilote-ibradev]", e)), 60_000);
  setInterval(() => { void passage().catch((e) => console.error("[pilote-ibradev]", e)); rapportDuSoir(); }, PERIODE_MS);
}

/** /qg/api/pilote-ibradev : etat, journal, marche/arret. */
export const piloteIbradevRouter = express.Router();
piloteIbradevRouter.get("/", (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  const jour = Date.now() - 24 * 3600_000;
  const j24 = etat.journal.filter((e) => e.t > jour);
  res.json({
    ok: true,
    disponible: piloteDisponible(),
    actif: etat.actif,
    dernierPassage: etat.dernierPassage,
    derniereErreur: etat.derniereErreur,
    jour: { envoyes: j24.filter((e) => e.statut === "envoye").length, ignores: j24.filter((e) => e.statut === "ignore").length, prospects: j24.filter((e) => e.prospect).length },
    journal: etat.journal.slice(-40).reverse(),
  });
});
piloteIbradevRouter.post("/actif", express.json(), (req: Request, res: Response) => {
  etat.actif = Boolean((req.body as Record<string, unknown>)?.actif);
  sauver();
  res.json({ ok: true, actif: etat.actif });
});
piloteIbradevRouter.post("/maintenant", async (_req: Request, res: Response) => {
  res.json({ ok: true, ...(await passage()) });
});
