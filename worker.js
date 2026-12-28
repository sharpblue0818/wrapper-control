const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-admin-key, x-tunnel-key, x-publish-key",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "cache-control": "no-store",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function loadWrappers(env) {
  const keys = [];
  let cursor;
  do {
    const page = await env.WRAPPER_BANS.list({ prefix: "wrapper:", cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  const wrappers = (await Promise.all(keys.map(async key => {
    const id = key.name.slice("wrapper:".length);
    const [item, banned] = await Promise.all([
      env.WRAPPER_BANS.get(key.name, "json"),
      env.WRAPPER_BANS.get(`ban:${id}`),
    ]);
    return item ? { ...item, group: item.group || "", banned: banned === "1" } : null;
  }))).filter(Boolean);
  wrappers.sort((a, b) => a.name.localeCompare(b.name));
  return wrappers;
}

async function notifySession(env, id, banned) {
  const objectId = env.WRAPPER_SESSIONS.idFromName(id);
  await env.WRAPPER_SESSIONS.get(objectId).fetch("https://session.internal/control", {
    method: "POST",
    body: JSON.stringify({ banned }),
  });
}

export class WrapperSession {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/control") {
      const { banned } = await request.json();
      if (banned) {
        for (const socket of this.ctx.getWebSockets()) socket.close(4003, "banned");
      }
      return json({ ok: true });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return json({ error: "WebSocket required" }, 426);
    }
    if (this.ctx.getWebSockets().length > 0) {
      return json({ error: "Wrapper is already in use" }, 409);
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    if (message === "ping") socket.send("pong");
  }

  async webSocketClose() {}
  async webSocketError() {}
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }

    const url = new URL(request.url);
    const sessionMatch = url.pathname.match(/^\/session\/([a-zA-Z0-9-]+)$/);
    const statusMatch = url.pathname.match(/^\/status\/([a-zA-Z0-9-]+)$/);

    if (request.method === "GET" && url.pathname === "/tunnel/current") {
      const current = await env.WRAPPER_BANS.get("tunnel:current", "json");
      return json(current || { url: "", online: false, updatedAt: null });
    }

    if (request.method === "GET" && url.pathname === "/tunnel/restart-request") {
      if (!env.TUNNEL_PUBLISH_KEY || request.headers.get("x-tunnel-key") !== env.TUNNEL_PUBLISH_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }
      const flag = await env.WRAPPER_BANS.get("control:restart-requested");
      if (flag) await env.WRAPPER_BANS.delete("control:restart-requested");
      return json({ requested: Boolean(flag), requestedAt: flag || null });
    }

    if (request.method === "GET" && url.pathname === "/assistant") {
      const target = await env.WRAPPER_BANS.get("control:assistant");
      return json({ target: target === "claude" ? "claude" : "codex" });
    }

    if (request.method === "POST" && url.pathname === "/poll/submit") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const question = String(body?.question || "").slice(0, 500);
      const answer = String(body?.answer || "").slice(0, 2000);
      const pageUrl = String(body?.pageUrl || "").slice(0, 2000);
      if (!question || !answer) {
        return json({ error: "question and answer are required" }, 400);
      }
      const id = crypto.randomUUID();
      const entry = { id, question, answer, pageUrl, submittedAt: new Date().toISOString() };
      await env.WRAPPER_BANS.put(`poll-answer:${id}`, JSON.stringify(entry), { expirationTtl: 2592000 });
      return json({ ok: true });
    }

    const streamMatch = url.pathname.match(/^\/stream\/([a-zA-Z0-9-]+)$/);
    const streamPublishMatch = url.pathname.match(/^\/stream\/([a-zA-Z0-9-]+)\/publish$/);
    const streamRestartRequestMatch = url.pathname.match(/^\/stream\/([a-zA-Z0-9-]+)\/restart-request$/);
    const streamRestartMatch = url.pathname.match(/^\/stream\/([a-zA-Z0-9-]+)\/restart$/);

    if (request.method === "GET" && streamMatch) {
      const id = streamMatch[1];
      const item = await env.WRAPPER_BANS.get(`wrapper:${id}`, "json");
      if (!item || item.kind !== "stream") return json({ error: "PC stream not found" }, 404);
      const current = await env.WRAPPER_BANS.get(`stream-current:${id}`, "json");
      const banned = (await env.WRAPPER_BANS.get(`ban:${id}`)) === "1";
      return json({ id, name: item.name, banned, url: current?.url || "", online: Boolean(current?.online), updatedAt: current?.updatedAt || null });
    }

    if (request.method === "POST" && streamPublishMatch) {
      const id = streamPublishMatch[1];
      const item = await env.WRAPPER_BANS.get(`wrapper:${id}`, "json");
      if (!item || item.kind !== "stream" || !item.publishKey || request.headers.get("x-publish-key") !== item.publishKey) {
        return json({ error: "Unauthorized" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const link = String(body?.url || "");
      if (link && !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(link)) {
        return json({ error: "Expected a Cloudflare Quick Tunnel URL" }, 400);
      }
      const current = { url: link, online: Boolean(body?.online && link), updatedAt: new Date().toISOString() };
      await env.WRAPPER_BANS.put(`stream-current:${id}`, JSON.stringify(current), { expirationTtl: 86400 });
      return json({ ok: true, ...current });
    }

    if (request.method === "GET" && streamRestartRequestMatch) {
      const id = streamRestartRequestMatch[1];
      const item = await env.WRAPPER_BANS.get(`wrapper:${id}`, "json");
      if (!item || item.kind !== "stream" || !item.publishKey || request.headers.get("x-publish-key") !== item.publishKey) {
        return json({ error: "Unauthorized" }, 401);
      }
      const flag = await env.WRAPPER_BANS.get(`stream-restart:${id}`);
      if (flag) await env.WRAPPER_BANS.delete(`stream-restart:${id}`);
      return json({ requested: Boolean(flag), requestedAt: flag || null });
    }

    if (request.method === "POST" && streamRestartMatch) {
      const id = streamRestartMatch[1];
      const item = await env.WRAPPER_BANS.get(`wrapper:${id}`, "json");
      if (!item || item.kind !== "stream" || !item.publishKey || request.headers.get("x-publish-key") !== item.publishKey) {
        return json({ error: "Unauthorized" }, 401);
      }
      await env.WRAPPER_BANS.put(`stream-restart:${id}`, new Date().toISOString(), { expirationTtl: 300 });
      return json({ ok: true, requested: true });
    }

    if (request.method === "POST" && url.pathname === "/tunnel/publish") {
      if (!env.TUNNEL_PUBLISH_KEY || request.headers.get("x-tunnel-key") !== env.TUNNEL_PUBLISH_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const link = String(body?.url || "");
      if (link && !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(link)) {
        return json({ error: "Expected a Cloudflare Quick Tunnel URL" }, 400);
      }
      const current = { url: link, online: Boolean(body?.online && link), updatedAt: new Date().toISOString() };
      await env.WRAPPER_BANS.put("tunnel:current", JSON.stringify(current), { expirationTtl: 86400 });
      return json({ ok: true, ...current });
    }

    if (sessionMatch) {
      const id = sessionMatch[1];
      if ((await env.WRAPPER_BANS.get(`ban:${id}`)) === "1") {
        return json({ error: "Wrapper is banned" }, 403);
      }
      const objectId = env.WRAPPER_SESSIONS.idFromName(id);
      return env.WRAPPER_SESSIONS.get(objectId).fetch(request);
    }

    if (request.method === "GET" && statusMatch) {
      const id = statusMatch[1];
      const banned = (await env.WRAPPER_BANS.get(`ban:${id}`)) === "1";
      return json({ id, banned });
    }

    if (request.method === "POST" && url.pathname === "/admin") {
      let body;
      try {
        body = JSON.parse(await request.text());
      } catch {
        return json({ error: "Invalid request" }, 400);
      }
      if (!env.ADMIN_KEY || body.key !== env.ADMIN_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }
      if (!env.WRAPPER_BANS) {
        return json({ error: "WRAPPER_BANS binding is missing" }, 500);
      }
      if (body.action === "list") {
        return json({ wrappers: await loadWrappers(env) });
      }
      if (body.action === "register" && /^[a-zA-Z0-9-]+$/.test(body.id) && typeof body.name === "string" && typeof body.url === "string") {
        const item = { id: body.id, name: body.name.slice(0, 200), url: body.url.slice(0, 2000), group: typeof body.group === "string" ? body.group.trim().slice(0, 100) : "" };
        await env.WRAPPER_BANS.put(`wrapper:${item.id}`, JSON.stringify(item));
        return json(item);
      }
      if (body.action === "register-stream" && typeof body.name === "string") {
        const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20);
        const publishKey = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
        const item = { id, name: body.name.slice(0, 200), kind: "stream", publishKey, group: typeof body.group === "string" ? body.group.trim().slice(0, 100) : "" };
        await env.WRAPPER_BANS.put(`wrapper:${id}`, JSON.stringify(item));
        return json(item);
      }
      if (body.action === "set-group" && /^[a-zA-Z0-9-]+$/.test(body.id) && typeof body.group === "string") {
        const item = await env.WRAPPER_BANS.get(`wrapper:${body.id}`, "json");
        if (!item) return json({ error: "Wrapper not found" }, 404);
        item.group = body.group.trim().slice(0, 100);
        await env.WRAPPER_BANS.put(`wrapper:${body.id}`, JSON.stringify(item));
        return json(item);
      }
      if (body.action === "group-state" && typeof body.group === "string" && typeof body.banned === "boolean") {
        const group = body.group.trim().slice(0, 100);
        if (!group) return json({ error: "Group is required" }, 400);
        const matching = (await loadWrappers(env)).filter(item => item.group === group);
        await Promise.all(matching.map(item => body.banned ? env.WRAPPER_BANS.put(`ban:${item.id}`, "1") : env.WRAPPER_BANS.delete(`ban:${item.id}`)));
        await Promise.all(matching.map(item => notifySession(env, item.id, body.banned)));
        return json({ group, banned: body.banned, count: matching.length });
      }
      if (body.action === "group-delete" && typeof body.group === "string") {
        const group = body.group.trim().slice(0, 100);
        if (!group) return json({ error: "Group is required" }, 400);
        const matching = (await loadWrappers(env)).filter(item => item.group === group);
        await Promise.all(matching.flatMap(item => [
          env.WRAPPER_BANS.put(`ban:${item.id}`, "1"),
          env.WRAPPER_BANS.delete(`wrapper:${item.id}`),
        ]));
        await Promise.all(matching.map(item => notifySession(env, item.id, true)));
        return json({ group, deleted: true, banned: true, count: matching.length });
      }
      if (body.action === "state" && /^[a-zA-Z0-9-]+$/.test(body.id) && typeof body.banned === "boolean") {
        if (body.banned) await env.WRAPPER_BANS.put(`ban:${body.id}`, "1");
        else await env.WRAPPER_BANS.delete(`ban:${body.id}`);
        await notifySession(env, body.id, body.banned);
        return json({ id: body.id, banned: body.banned });
      }
      if (body.action === "delete" && /^[a-zA-Z0-9-]+$/.test(body.id)) {
        await Promise.all([
          env.WRAPPER_BANS.put(`ban:${body.id}`, "1"),
          env.WRAPPER_BANS.delete(`wrapper:${body.id}`),
        ]);
        await notifySession(env, body.id, true);
        return json({ id: body.id, deleted: true, banned: true });
      }
      if (body.action === "poll-answers") {
        const answers = [];
        let cursor;
        do {
          const page = await env.WRAPPER_BANS.list({ prefix: "poll-answer:", cursor });
          for (const k of page.keys) {
            const item = await env.WRAPPER_BANS.get(k.name, "json");
            if (item) answers.push(item);
          }
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        answers.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
        return json({ answers });
      }
      if (body.action === "poll-delete-answer" && typeof body.id === "string") {
        await env.WRAPPER_BANS.delete(`poll-answer:${body.id}`);
        return json({ ok: true });
      }
      if (body.action === "poll-clear-answers") {
        let cursor;
        do {
          const page = await env.WRAPPER_BANS.list({ prefix: "poll-answer:", cursor });
          await Promise.all(page.keys.map(k => env.WRAPPER_BANS.delete(k.name)));
          cursor = page.list_complete ? undefined : page.cursor;
        } while (cursor);
        return json({ ok: true });
      }
      if (body.action === "tunnel-restart") {
        await env.WRAPPER_BANS.put("control:restart-requested", new Date().toISOString(), { expirationTtl: 300 });
        return json({ ok: true, requested: true });
      }
      if (body.action === "set-assistant" && (body.target === "codex" || body.target === "claude")) {
        await env.WRAPPER_BANS.put("control:assistant", body.target);
        return json({ ok: true, target: body.target });
      }
      return json({ error: "Invalid admin action" }, 400);
    }

    if (request.method === "POST" && url.pathname === "/admin/state") {
      if (!env.ADMIN_KEY || request.headers.get("x-admin-key") !== env.ADMIN_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      if (!body || !/^[a-zA-Z0-9-]+$/.test(body.id) || typeof body.banned !== "boolean") {
        return json({ error: "Expected { id, banned }" }, 400);
      }

      if (body.banned) {
        await env.WRAPPER_BANS.put(`ban:${body.id}`, "1");
      } else {
        await env.WRAPPER_BANS.delete(`ban:${body.id}`);
      }
      await notifySession(env, body.id, body.banned);

      return json({ id: body.id, banned: body.banned });
    }

    if (url.pathname === "/admin/wrappers") {
      if (!env.ADMIN_KEY || request.headers.get("x-admin-key") !== env.ADMIN_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }

      if (request.method === "GET") {
        const keys = await env.WRAPPER_BANS.list({ prefix: "wrapper:" });
        const wrappers = [];
        for (const key of keys.keys) {
          const item = await env.WRAPPER_BANS.get(key.name, "json");
          if (item) wrappers.push(item);
        }
        wrappers.sort((a, b) => a.name.localeCompare(b.name));
        return json({ wrappers });
      }

      if (request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400);
        }
        if (!body || !/^[a-zA-Z0-9-]+$/.test(body.id) || typeof body.name !== "string" || typeof body.url !== "string") {
          return json({ error: "Expected { id, name, url }" }, 400);
        }
        const item = { id: body.id, name: body.name.slice(0, 200), url: body.url.slice(0, 2000) };
        await env.WRAPPER_BANS.put(`wrapper:${item.id}`, JSON.stringify(item));
        return json(item);
      }
    }

    const deleteMatch = url.pathname.match(/^\/admin\/wrappers\/([a-zA-Z0-9-]+)$/);
    if (request.method === "DELETE" && deleteMatch) {
      if (!env.ADMIN_KEY || request.headers.get("x-admin-key") !== env.ADMIN_KEY) {
        return json({ error: "Unauthorized" }, 401);
      }
      const id = deleteMatch[1];
      await Promise.all([
        env.WRAPPER_BANS.delete(`wrapper:${id}`),
        env.WRAPPER_BANS.put(`ban:${id}`, "1"),
      ]);
      await notifySession(env, id, true);
      return json({ id, deleted: true, banned: true });
    }

    return json({ service: "wrapper-control", ok: true });
  },
};
