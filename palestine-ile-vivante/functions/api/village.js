// Cloudflare Pages : relaie la connexion (WebSocket) vers le serveur du village commun (Worker « palestine-village », lien de service VILLAGE_SRV).
export function onRequest({ request, env }) {
  if (!env.VILLAGE_SRV) return new Response('Serveur du village non relié', { status: 503 });
  const url = new URL(request.url); url.pathname = '/api/village';
  return env.VILLAGE_SRV.fetch(new Request(url, request));
}
