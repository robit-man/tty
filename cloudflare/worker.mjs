import {workspaceSSO} from './workspace-sso.mjs';
import {carrierIngress} from './carriers.mjs';
export {TTYCarrierIngress} from './carriers.mjs';

// Cloudflare remains a thin control plane for TTY: the terminal transports are the
// external relays the client races, so a spent Durable Object quota or an unavailable
// relay answers with the same 503 the offline provider states use, never an opaque
// 1101. Clients treat that as one more failing candidate and fail over.
const offline = () => new Response('Provider is offline', {status:503, headers:{'Cache-Control':'no-store'}});

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/v1/carriers/')) return carrierIngress(request, env).catch(offline);
    if (url.pathname === '/v1/workspace-sso-enabled' || url.pathname.startsWith('/v1/workspace-sso/')) {
      return workspaceSSO(request, env);
    }
    if (url.pathname === '/mcp' || url.pathname === '/v1/resolve'
        || url.pathname.startsWith('/v1/browser/') || url.pathname.startsWith('/v1/terminal/')) {
      return Promise.resolve(env.TTY_RELAY.fetch(
        new Request('https://tty.pointblankllc.com' + url.pathname + url.search, request))).catch(offline);
    }
    return env.ASSETS.fetch(request);
  },
};
