// Village commun (en ligne) : le navigateur n'est qu'une fenêtre sur le village qui vit sur le serveur (serveur/village.js).
// - l'état reçu du serveur est recopié dans la simulation locale, sans la remplacer (la scène 3D et l'interface gardent leurs références) ;
// - entre deux envois, seuls les habitants qui marchent avancent ici, pour que le mouvement reste fluide ;
// - chaque geste du conseil est envoyé au serveur (et appliqué tout de suite ici pour la réponse à l'écran).
import { Simulation } from './sim/simulation.js';

const OPS = ['dire', 'confierMetier', 'annoncer', 'repondreRequete', 'ignorerRequete', 'donnerAuHabitant', 'amender', 'accorderRepos', 'fixerSalaire', 'fixerPrix', 'distribuer', 'commercer', 'lancerProjet'];
const CLES = ['temps', 'journal', 'flux', 'requetes', 'nextRequete', 'res', 'prix', 'prixRemede', 'salaire', 'dettes', 'monde', 'foyers', 'projet', 'meteo', 'navire', 'historique', 'stats'];
const VITESSE_MARCHE = 1.45;   // comme src/sim/simulation.js

// état de la pensée vu depuis le navigateur (le vrai penseur est sur le serveur)
class PenseurDistant {
  constructor() { this.mode = 'partage'; this.disponible = false; this.pret = false; this.modele = ''; this.derniereErreur = ''; this.actifs = 0; this.groupe = []; this.stats = { appels: 0, ok: 0, echecs: 0, ms: 0 }; }
  maj(p) { if (!p) return; this.disponible = p.disponible; this.pret = p.pret; this.modele = p.modele; this.derniereErreur = p.erreur || ''; this.actifs = p.actifs || 0; this.groupe = new Array(p.actifs || 0); this.stats = p.stats || this.stats; }
  verifier() {} tick() {} reflechir() {}
}

export class Lien {
  constructor() {
    this.sim = null; this.ws = null; this.vitesse = 0; this.pause = false; this.presents = 0; this.connecte = false;
    this.penseur = new PenseurDistant(); this.file = []; this.essais = 0; this.surRefus = null;
    this.premier = new Promise((ok, ko) => { this.premierOk = ok; this.premierKo = ko; });
    this.ouvrir();
  }
  ouvrir() {
    const url = new URL('api/village', location.href); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url); this.ws = ws;
    ws.addEventListener('open', () => { this.connecte = true; this.essais = 0; for (const m of this.file.splice(0)) ws.send(m); });
    ws.addEventListener('message', (e) => this.recevoir(e.data));
    ws.addEventListener('close', () => {
      this.connecte = false; if (this.ws !== ws) return;
      if (!this.sim && ++this.essais > 4) return this.premierKo(new Error('Serveur du village injoignable.'));
      setTimeout(() => this.ouvrir(), Math.min(10000, 800 * 2 ** this.essais++));   // reconnexion automatique
    });
  }
  recevoir(data) {
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t === 'refus') { this.surRefus?.(m.texte); return; }
    if (m.t !== 'etat') return;
    this.vitesse = m.vitesse; this.pause = m.pause; this.presents = m.presents; this.penseur.maj(m.pensee);
    if (!this.sim) { this.premierOk(m.etat); return; }
    try { synchroniser(this.sim, m.etat); } catch (e) { console.warn('état du village illisible', e); }
  }
  envoyer(op, args) { const m = JSON.stringify({ t: 'action', op, args }); if (this.connecte) this.ws.send(m); else this.file.push(m); }
  // branche la simulation locale : chaque geste du conseil part aussi au serveur
  attacher(sim) {
    this.sim = sim;
    for (const op of OPS) { const f = sim[op].bind(sim); sim[op] = (...args) => { this.envoyer(op, args); return f(...args); }; }
  }
  changerVitesse(v) { this.vitesse = v; this.envoyer('vitesse', [v]); }
  // entre deux envois du serveur : les habitants en chemin continuent d'avancer (rien d'autre ne change ici)
  animer(dtReel) {
    const sim = this.sim; if (!sim || !this.vitesse || this.pause) return;
    const dt = Math.min(0.1, dtReel) * this.vitesse;
    for (const v of sim.habitants) {
      if (v.statut !== 'agit' || v.conversation || !v.path || !v.path.length) continue;
      let pas = VITESSE_MARCHE * dt * (v.age > 66 ? 0.75 : v.age < 9 ? 0.9 : 1) * (v.besoins.energie < 20 ? 0.8 : 1);
      let i = 0;
      while (pas > 0 && i < v.path.length) {
        const p = v.path[i], dx = p.x - v.x, dz = p.z - v.z, d = Math.hypot(dx, dz);
        if (d <= pas) { v.x = p.x; v.z = p.z; pas -= d; i++; } else { v.x += (dx / d) * pas; v.z += (dz / d) * pas; v.dir = Math.atan2(dx, dz); pas = 0; }
      }
      if (i) v.path = v.path.slice(Math.min(i, v.path.length - 1));   // garde le dernier point : l'arrivée est décidée par le serveur
    }
  }
}

// recopie l'état du serveur dans la simulation affichée, et prévient l'interface de ce qui est nouveau
export function synchroniser(sim, json) {
  const n = Simulation.charger(json);
  const journalAvant = sim.journal.length ? sim.journal[sim.journal.length - 1] : null;
  const requeteMax = sim.requetes.reduce((m, r) => Math.max(m, r.id || 0), 0);
  const bonusAvant = { ...sim.bonus }, projetAvant = sim.projet?.cle || null;
  for (const k of CLES) sim[k] = n[k];
  sim.bonus = n.bonus;
  const nouveaux = [];
  for (const b of n.batiments) {
    const a = sim.batimentsParId[b.id];
    if (!a) { sim.batiments.push(b); sim.batimentsParId[b.id] = b; nouveaux.push(b); } else { a.nom = b.nom; a.famille = b.famille; }
  }
  sim.nav = n.nav;
  n.habitants.forEach((w, i) => {
    const v = sim.habitants[i];
    if (!v) { sim.habitants.push(w); return; }
    for (const k of Object.keys(v)) if (!(k in w)) delete v[k];
    Object.assign(v, w);
  });
  sim.rng.state = n.rng.state; sim.derniereHeure = n.derniereHeure; sim.cacheRoster = null; sim.cacheMembres = null;
  // événements pour l'affichage (nouveaux bâtiments, chantiers, demandes, nouvelles du journal)
  for (const b of nouveaux) sim.emit('construction', { cle: b.type === 'puits' ? 'puits' : 'maison', batiment: b });
  for (const k of ['jetee', 'ecole']) if (n.bonus[k] && !bonusAvant[k]) sim.emit('construction', { cle: k, batiment: null });
  if ((sim.projet?.cle || null) !== projetAvant) sim.emit('projet', sim.projet);
  for (const r of sim.requetes) if ((r.id || 0) > requeteMax && !r.repondue) sim.emit('requete', r);
  if (journalAvant) {
    const i = sim.journal.findIndex((e) => e.t === journalAvant.t && e.texte === journalAvant.texte);
    if (i >= 0) for (const e of sim.journal.slice(i + 1)) sim.emit('journal', e);
  }
}
