// Cloudflare Pages : indique au jeu qu'il tourne en ligne et que la pensée passe par Groq (équivalent de api/config.js pour Vercel).
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
export const onRequest = () => json(200, { mode: 'groq' });
