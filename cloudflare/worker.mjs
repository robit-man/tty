export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/mcp' || url.pathname === '/v1/resolve'
        || url.pathname.startsWith('/v1/browser/') || url.pathname.startsWith('/v1/terminal/')) {
      return env.TTY_RELAY.fetch(new Request('https://tty.pointblankllc.com' + url.pathname + url.search, request));
    }
    return env.ASSETS.fetch(request);
  },
};
