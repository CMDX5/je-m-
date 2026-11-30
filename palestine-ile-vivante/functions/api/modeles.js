// Cloudflare Pages : liste les modèles Groq accessibles avec la clé du joueur (sert aussi à vérifier la clé).
// La clé arrive dans l'en-tête x-groq-key ; elle n'est ni stockée ni journalisée.
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
export async function onRequest({ request }) {
  const cle = request.headers.get('x-groq-key');
  if (!cle) return json(401, { erreur: 'clé manquante' });
  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${cle}` } });
    if (r.status === 401 || r.status === 403) return json(401, { erreur: 'clé refusée par Groq' });
    if (!r.ok) return json(502, { erreur: `Groq a répondu ${r.status}` });
    const j = await r.json();
    return json(200, { modeles: (j.data || []).map((m) => m.id) });
  } catch {
    return json(502, { erreur: 'Groq injoignable' });
  }
}
