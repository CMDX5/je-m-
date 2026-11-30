// Serveur du village commun (Cloudflare Worker + objet durable « Village »).
// Un seul village pour tout le monde : la simulation tourne ici (mêmes fichiers que le jeu, src/sim/),
// les visiteurs s'y connectent par WebSocket, voient le même état et gouvernent tous ensemble (chacun est « le conseil »).
// Le temps n'avance que si quelqu'un regarde. La pensée passe par Groq avec UNE clé, gardée en secret sur le serveur
// (secret GROQ_KEY du Worker) : elle n'est jamais envoyée aux navigateurs.
import { Simulation } from '../src/sim/simulation.js';
import { promptLot, appliquerLot } from '../src/sim/penseur-claude.js';

const CLE_ETAT = 'village-1';   // changer ce nom repart d'un village neuf
const PAS_MS = 250, DIFFUSION_MS = 2500, SAUVEGARDE_MS = 30000, SEUIL_ATTENTE = 10;
const VITESSES = [0, 1, 4, 15, 60];
const TAILLE_GROUPE = 12, ECART_MIN_MS = 2500;
const PREFERENCES = ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3-32b', 'llama-3.1-8b-instant'];
// gestes du conseil autorisés depuis un navigateur, avec le type de chaque argument
const OPS = {
  dire: ['n', 's'], confierMetier: ['n', 's'], annoncer: ['s'], repondreRequete: ['n', 's'], ignorerRequete: ['n'],
  donnerAuHabitant: ['n', 's', 'n'], amender: ['n', 'n'], accorderRepos: ['n'], fixerSalaire: ['n'], fixerPrix: ['n'],
  distribuer: ['n'], commercer: ['s'], lancerProjet: ['s'], vitesse: ['n'],
};

const duree = (t) => { let ms = 0; for (const [, n, u] of String(t || '').matchAll(/([\d.]+)(ms|h|m|s)/g)) ms += Number(n) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[u]; return ms; };
function extraireJson(t) {
  const s = String(t || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try { return JSON.parse(s); } catch { /* on cherche l'objet */ }
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i >= 0 && j > i) return JSON.parse(s.slice(i, j + 1));
  throw new SyntaxError('JSON introuvable');
}

// Pensée des habitants avec la clé unique du serveur (même logique que src/sim/penseur-groq.js, sans navigateur).
class PenseurServeur {
  constructor(v) {
    this.v = v; this.cle = v.env.GROQ_KEY || ''; this.modele = ''; this.disponibles = [];
    this.disponible = false; this.pret = false; this.actifs = 0; this.groupe = [];
    this.stats = { appels: 0, ok: 0, echecs: 0, ms: 0 }; this.derniereErreur = '';
    this.pauseJusqua = 0; this.dernierEnvoi = -Infinity; this.jetonsParEnvoi = 4000; this.verifEnCours = false;
  }
  infos() { return { modele: this.modele, disponible: this.disponible, pret: this.pret, erreur: this.derniereErreur, actifs: this.actifs ? this.groupe.length : 0, stats: this.stats }; }
  async verifier() {
    if (this.verifEnCours) return; this.verifEnCours = true;
    try {
      if (!this.cle) { this.derniereErreur = 'Le propriétaire du site doit encore enregistrer la clé Groq du serveur.'; return; }
      const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${this.cle}` } });
      if (r.status === 401 || r.status === 403) { this.derniereErreur = 'Groq refuse la clé du serveur.'; return; }
      if (!r.ok) { this.derniereErreur = `Groq indisponible (${r.status}).`; return; }
      const dispo = ((await r.json()).data || []).map((m) => m.id);
      this.disponibles = [...PREFERENCES.filter((m) => dispo.includes(m)), ...dispo.filter((m) => !PREFERENCES.includes(m) && !/whisper|guard|tts|embed|orpheus|playai|compound/i.test(m))];
      this.modele = this.disponibles[0] || '';
      this.disponible = !!this.modele;
      this.derniereErreur = this.modele ? '' : 'Aucun modèle de discussion disponible sur le compte Groq.';
    } catch { this.derniereErreur = 'Groq injoignable pour le moment.'; }
    finally { this.pret = true; this.verifEnCours = false; if (!this.disponible) this.pauseJusqua = Date.now() + 30000; }
  }
  tick() {
    const t = Date.now();
    if (this.actifs || t < this.pauseJusqua || t - this.dernierEnvoi < ECART_MIN_MS) return;
    if (!this.disponible) { this.verifier(); return; }
    const ids = this.v.sim.demandes().slice(0, TAILLE_GROUPE);
    if (ids.length) this.lancer(ids);
  }
  reglerRythme(q) {
    if (!q) return; const t = Date.now();
    if (Number.isFinite(q.jetons) && q.jetons < this.jetonsParEnvoi * 1.1) this.pauseJusqua = Math.max(this.pauseJusqua, t + Math.min(65000, duree(q.jetonsReset) + 300));
    if (Number.isFinite(q.requetes) && q.requetes < 1) this.pauseJusqua = Math.max(this.pauseJusqua, t + Math.min(65000, duree(q.requetesReset) + 300));
  }
  async lancer(ids) {
    const sim = this.v.sim, prompt = promptLot(sim, ids);
    for (const id of ids) sim.marquerEnvoye(id);
    this.actifs = 1; this.groupe = ids; this.dernierEnvoi = Date.now(); this.stats.appels++;
    const t0 = Date.now();
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', headers: { Authorization: `Bearer ${this.cle}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.modele, temperature: 0.8, max_tokens: 4000, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }),
      });
      const quota = { jetons: Number(r.headers.get('x-ratelimit-remaining-tokens')), jetonsReset: r.headers.get('x-ratelimit-reset-tokens') || '', requetes: Number(r.headers.get('x-ratelimit-remaining-requests')), requetesReset: r.headers.get('x-ratelimit-reset-requests') || '' };
      if (r.status === 429) throw Object.assign(new Error('limite'), { attente: Number(r.headers.get('retry-after')) || 20 });
      if (r.status === 401 || r.status === 403) { this.disponible = false; throw new Error('Groq refuse la clé du serveur.'); }
      if (!r.ok) throw new Error(`Groq a répondu ${r.status}`);
      const j = await r.json();
      if (sim !== this.v.sim) return;
      if (j.usage?.total_tokens) this.jetonsParEnvoi = this.jetonsParEnvoi * 0.5 + j.usage.total_tokens * 0.5;
      this.reglerRythme(quota);
      const n = appliquerLot(sim, ids, extraireJson(j.choices?.[0]?.message?.content ?? ''));
      this.stats.ok += n; this.stats.echecs += ids.length - n; this.derniereErreur = '';
      const ms = Date.now() - t0; this.stats.ms = this.stats.ms ? this.stats.ms * 0.7 + ms * 0.3 : ms;
      this.v.bientot();
    } catch (e) {
      for (const id of ids) sim.echec(id);
      this.stats.echecs += ids.length;
      if (e.attente) {
        const suivant = this.disponibles[this.disponibles.indexOf(this.modele) + 1];
        if (e.attente > 90 && suivant) { this.modele = suivant; this.pauseJusqua = Date.now() + 2000; this.derniereErreur = ''; }
        else { this.pauseJusqua = Date.now() + e.attente * 1000; this.derniereErreur = e.attente > 15 ? `Limite gratuite de Groq atteinte : les habitants reprennent dans ${Math.ceil(e.attente)} s.` : ''; }
      } else { this.pauseJusqua = Date.now() + 5000; this.derniereErreur = e instanceof SyntaxError ? 'Réponse de Groq illisible, nouvel essai dans un instant.' : e.message; }
    } finally { this.actifs = 0; this.groupe = []; }
  }
}

export class Village {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sim = null; this.vitesse = 4; this.pause = false;
    this.socks = new Map(); this.boucle = null; this.dernier = 0; this.derniereDiffusion = 0; this.derniereSauvegarde = 0; this.diffusionPrevue = false;
    this.penseur = new PenseurServeur(this);
  }
  async charger() {
    if (this.sim) return;
    const e = await this.ctx.storage.get(CLE_ETAT);
    if (e) { try { this.sim = Simulation.charger(e.sim); this.vitesse = VITESSES.includes(e.vitesse) ? e.vitesse : 4; } catch (err) { console.log('état illisible', err); } }
    if (!this.sim) this.sim = new Simulation({ seed: 2026 }).init();
  }
  async sauver() { if (this.sim) await this.ctx.storage.put(CLE_ETAT, { sim: this.sim.serialiser(), vitesse: this.vitesse }); this.derniereSauvegarde = Date.now(); }
  async fetch(req) {
    await this.charger();
    if (req.headers.get('Upgrade') !== 'websocket') return Response.json({ presents: this.socks.size, horodatage: this.sim.horodatage(), vitesse: this.vitesse, pensee: this.penseur.infos() }, { headers: { 'Cache-Control': 'no-store' } });
    const [client, s] = Object.values(new WebSocketPair());
    s.accept();
    this.socks.set(s, { actions: [] });
    s.addEventListener('message', (e) => this.message(s, e.data));
    const fin = () => this.quitter(s);
    s.addEventListener('close', fin); s.addEventListener('error', fin);
    this.envoyer(s, this.message_etat());
    this.demarrer();
    return new Response(null, { status: 101, webSocket: client });
  }
  demarrer() {
    if (this.boucle) return;
    this.dernier = Date.now();
    this.boucle = setInterval(() => this.pas(), PAS_MS);
  }
  quitter(s) {
    if (!this.socks.delete(s)) return;
    if (!this.socks.size) { clearInterval(this.boucle); this.boucle = null; this.sauver(); }   // plus personne : le temps s'arrête
    else this.bientot();
  }
  pas() {
    const t = Date.now(), dt = Math.min(1, (t - this.dernier) / 1000); this.dernier = t;
    this.pause = this.vitesse > 0 && this.sim.nbAttente() > SEUIL_ATTENTE;   // le temps attend que les habitants aient fini de réfléchir
    try { if (this.vitesse > 0 && !this.pause) this.sim.update(dt * this.vitesse); } catch (e) { console.log('simulation', e); }
    this.penseur.tick();
    if (t - this.derniereDiffusion >= DIFFUSION_MS) this.diffuser();
    if (t - this.derniereSauvegarde >= SAUVEGARDE_MS) this.sauver();
  }
  message_etat() {
    return JSON.stringify({ t: 'etat', etat: this.sim.serialiser(), vitesse: this.vitesse, pause: this.pause, presents: this.socks.size, pensee: this.penseur.infos() });
  }
  envoyer(s, m) { try { s.send(m); } catch { this.quitter(s); } }
  diffuser() { this.derniereDiffusion = Date.now(); this.diffusionPrevue = false; const m = this.message_etat(); for (const s of [...this.socks.keys()]) this.envoyer(s, m); }
  bientot() { if (this.diffusionPrevue) return; this.diffusionPrevue = true; setTimeout(() => this.diffuser(), 150); }
  message(s, data) {
    let m; try { m = JSON.parse(typeof data === 'string' ? data : ''); } catch { return; }
    if (!m || m.t !== 'action' || !Object.hasOwn(OPS, m.op) || !Array.isArray(m.args)) return;
    const info = this.socks.get(s); if (!info) return;
    const t = Date.now(); info.actions = info.actions.filter((x) => t - x < 10000);
    if (info.actions.length >= 20) return this.envoyer(s, JSON.stringify({ t: 'refus', texte: 'Trop de décisions d’un coup : attendez quelques secondes.' }));
    const types = OPS[m.op], args = m.args.slice(0, types.length);
    for (let i = 0; i < types.length; i++) {
      const a = args[i];
      if (types[i] === 'n' ? !(typeof a === 'number' && Number.isFinite(a)) : !(typeof a === 'string' && a.length <= 600)) return;
    }
    info.actions.push(t);
    try {
      if (m.op === 'vitesse') { if (VITESSES.includes(args[0])) this.vitesse = args[0]; }
      else this.sim[m.op](...args);
    } catch (e) { console.log('geste refusé', m.op, e); }
    this.bientot();
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/village') return env.VILLAGE.get(env.VILLAGE.idFromName('ile')).fetch(req);
    return new Response('Palestine — Île Vivante : serveur du village commun.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },
};
