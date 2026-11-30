// Cloudflare Pages : transmet à Groq ce que perçoivent les habitants et renvoie leurs décisions (équivalent de api/pensee.js pour Vercel).
// La clé du joueur arrive dans l'en-tête x-groq-key ; elle n'est ni stockée ni journalisée.
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
export async function onRequest({ request }) {
  if (request.method !== 'POST') return json(405, { erreur: 'POST attendu' });
  const cle = request.headers.get('x-groq-key');
  if (!cle) return json(401, { erreur: 'clé manquante' });
  let corps = {}; try { corps = await request.json(); } catch {}
  const { prompt, modele } = corps || {};
  if (typeof prompt !== 'string' || !prompt || prompt.length > 120000 || typeof modele !== 'string') return json(400, { erreur: 'requête invalide' });
  try {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cle}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modele, temperature: 0.8, max_tokens: 4000, response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    // quotas restants annoncés par Groq : le jeu s'en sert pour régler son rythme
    const quota = {
      jetons: Number(r.headers.get('x-ratelimit-remaining-tokens')),
      jetonsReset: r.headers.get('x-ratelimit-reset-tokens') || '',
      requetes: Number(r.headers.get('x-ratelimit-remaining-requests')),
      requetesReset: r.headers.get('x-ratelimit-reset-requests') || '',
    };
    if (r.status === 429) return json(429, { erreur: 'limite Groq atteinte', attente: Number(r.headers.get('retry-after')) || 20, quota });
    if (r.status === 401 || r.status === 403) return json(401, { erreur: 'clé refusée par Groq' });
    if (!r.ok) return json(502, { erreur: `Groq a répondu ${r.status} : ${(await r.text()).slice(0, 200)}` });
    const j = await r.json();
    return json(200, { texte: j.choices?.[0]?.message?.content ?? '', quota, jetonsUtilises: j.usage?.total_tokens ?? null });
  } catch {
    return json(502, { erreur: 'Groq injoignable' });
  }
}
