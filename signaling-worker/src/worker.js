import { DurableObject } from 'cloudflare:workers';
import { isGoogleController } from './auth.js';
import { isAllowedOrigin } from './origin.mjs';
import { serveWindowsInstaller } from './windows-download.js';

const ROOM_PATH = /^\/rooms\/([a-f0-9]{64})\/socket$/;
const KEY = /^[a-f0-9]{64}$/;
const JOIN_MS = 10_000;
const HOST_START_MS = 60_000;
const MAX_VIEWERS = 2;
const MAX_PENDING = 4;
const MAX_SIGNAL_LENGTH = 24_000;
const INTERNAL_ROOM = 'https://room.internal/';

function hex(bytes) {
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function newKey() {
    return hex(crypto.getRandomValues(new Uint8Array(32)));
}

async function hashKey(key) {
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))));
}

function corsHeaders(origin) {
    return {
        'Access-Control-Allow-Origin': origin,
        'Cache-Control': 'no-store',
        Vary: 'Origin',
    };
}

function validSignal(data, role) {
    if (!data || typeof data !== 'object') return false;
    if (data.type === (role === 'host' ? 'offer' : 'answer')) {
        return typeof data.sdp === 'string' && /^v=0\r?\n/.test(data.sdp)
            && Object.keys(data).every(key => key === 'type' || key === 'sdp');
    }
    if (data.type !== 'ice' || !Object.keys(data).every(key => key === 'type' || key === 'candidate')) return false;
    const candidate = data.candidate;
    return candidate && typeof candidate.candidate === 'string' && candidate.candidate.length <= 2048
        && (candidate.sdpMid == null || typeof candidate.sdpMid === 'string' && candidate.sdpMid.length < 64)
        && (candidate.sdpMLineIndex == null || Number.isInteger(candidate.sdpMLineIndex)
            && candidate.sdpMLineIndex >= 0 && candidate.sdpMLineIndex <= 255)
        && (candidate.usernameFragment == null || typeof candidate.usernameFragment === 'string'
            && candidate.usernameFragment.length <= 256)
        && Object.keys(candidate).every(key => ['candidate', 'sdpMid', 'sdpMLineIndex', 'usernameFragment'].includes(key));
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (!url.search && url.pathname === '/downloads/windows') return serveWindowsInstaller(request);

        const origin = request.headers.get('Origin');
        if (!origin || !isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) return new Response(null, { status: 403 });
        const headers = corsHeaders(origin);

        if (!url.search && url.pathname === '/rooms' && request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: {
                ...headers,
                'Access-Control-Allow-Methods': 'POST',
                'Access-Control-Allow-Headers': 'authorization, content-type',
                'Access-Control-Max-Age': '600',
            } });
        }
        if (!url.search && url.pathname === '/rooms' && request.method === 'POST') {
            let authenticated;
            try {
                authenticated = await isGoogleController(request.headers.get('Authorization'), env.FIREBASE_PROJECT_ID);
            } catch {
                return new Response(null, { status: 503, headers });
            }
            if (!authenticated) return new Response(null, { status: 401, headers });
            const room = newKey();
            const hostKey = newKey();
            const viewerKey = newKey();
            const [host, viewer] = await Promise.all([hashKey(hostKey), hashKey(viewerKey)]);
            const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
            const response = await stub.fetch(INTERNAL_ROOM, { method: 'POST', body: JSON.stringify({ host, viewer }) });
            if (!response.ok) return new Response(null, { status: 503, headers });
            return Response.json({ room, hostKey, viewerKey }, { status: 201, headers });
        }

        const room = !url.search && ROOM_PATH.exec(url.pathname)?.[1];
        if (room && request.method === 'GET' && request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
            const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
            return stub.fetch(INTERNAL_ROOM, { headers: { Upgrade: 'websocket' } });
        }
        return new Response(null, { status: 404, headers });
    },
};

export class ShareRoom extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.room = null;
        ctx.blockConcurrencyWhile(async () => {
            this.room = await ctx.storage.get('room') ?? null;
        });
    }

    sockets(role) {
        return this.ctx.getWebSockets().filter(socket => socket.readyState === 1
            && socket.deserializeAttachment()?.role === role);
    }

    send(socket, message) {
        if (socket?.readyState !== 1) return;
        try { socket.send(JSON.stringify(message)); } catch { socket.close(1011, 'Connection lost'); }
    }

    close(socket, type, code = 1000) {
        if (type) this.send(socket, { type });
        socket.close(code);
    }

    async fetch(request) {
        if (request.method === 'POST') {
            if (this.room) return new Response(null, { status: 409 });
            const keys = await request.json();
            const now = Date.now();
            this.room = { keys, startBy: now + HOST_START_MS };
            await this.ctx.storage.put('room', this.room);
            await this.ctx.storage.setAlarm(this.room.startBy);
            return new Response(null, { status: 201 });
        }
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
            return new Response(null, { status: 426 });
        }
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server);
        const now = Date.now();
        if (!this.room) {
            this.close(server, 'unavailable');
        } else if (this.sockets('pending').length >= MAX_PENDING) {
            this.close(server, 'unavailable', 1013);
        } else {
            server.serializeAttachment({ role: 'pending', expires: now + JOIN_MS });
            await this.scheduleAlarm();
        }
        return new Response(null, { status: 101, webSocket: client });
    }

    async scheduleAlarm() {
        if (!this.room) return;
        const host = this.sockets('host')[0];
        const next = Math.min(host ? Infinity : this.room.startBy,
            ...this.sockets('pending').map(socket => socket.deserializeAttachment().expires));
        if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
        else await this.ctx.storage.deleteAlarm();
    }

    async end(type) {
        if (!this.room) return;
        this.room = null;
        for (const socket of this.ctx.getWebSockets()) this.close(socket, type);
        await this.ctx.storage.deleteAll();
        await this.ctx.storage.deleteAlarm();
    }

    async alarm() {
        if (!this.room) return;
        const now = Date.now();
        if (!this.sockets('host').length && this.room.startBy <= now) {
            await this.end('unavailable');
            return;
        }
        for (const socket of this.sockets('pending')) {
            if (socket.deserializeAttachment().expires <= now) this.close(socket, 'unavailable');
        }
        await this.scheduleAlarm();
    }

    async join(socket, message, pending) {
        const { role, key } = message;
        if (message.type !== 'join' || (role !== 'host' && role !== 'viewer')
            || typeof key !== 'string' || !KEY.test(key)) {
            this.close(socket, 'unavailable', 1008);
            return;
        }
        const hash = await hashKey(key);
        const now = Date.now();
        if (socket.readyState !== 1 || socket.deserializeAttachment()?.role !== 'pending') return;
        if (!this.room || pending.expires <= now || hash !== this.room.keys[role]) {
            this.close(socket, 'unavailable', 1008);
            return;
        }
        const host = this.sockets('host')[0];
        if (role === 'host') {
            if (host || this.room.startBy <= now) {
                this.close(socket, 'unavailable');
                return;
            }
        } else if (!host) {
            this.close(socket, 'unavailable');
            return;
        } else if (this.sockets('viewer').length >= MAX_VIEWERS) {
            this.close(socket, 'full');
            return;
        }
        const peer = role === 'viewer' ? crypto.randomUUID() : undefined;
        socket.serializeAttachment({ role, peer });
        this.send(socket, { type: 'ready' });
        if (peer) this.send(host, { type: 'viewer', peer });
        await this.scheduleAlarm();
    }

    async webSocketMessage(socket, raw) {
        if (!this.room) return;
        const sender = socket.deserializeAttachment();
        let message;
        if (typeof raw === 'string' && raw.length <= MAX_SIGNAL_LENGTH) {
            try { message = JSON.parse(raw); } catch { /* Rejected below. */ }
        }
        if (!sender || !message || typeof message !== 'object') {
            this.close(socket, 'unavailable', 1008);
            return;
        }

        if (sender.role === 'pending') {
            await this.join(socket, message, sender);
            return;
        }
        if (sender.role === 'host' && message.type === 'revoke') {
            await this.end('revoked');
            return;
        }
        if (message.type !== 'signal' || !validSignal(message.data, sender.role)) {
            this.close(socket, 'unavailable', 1008);
            return;
        }
        if (sender.role === 'host') {
            const target = this.sockets('viewer').find(viewer => viewer.deserializeAttachment().peer === message.peer);
            this.send(target, { type: 'signal', data: message.data });
        } else {
            this.send(this.sockets('host')[0], { type: 'signal', peer: sender.peer, data: message.data });
        }
    }

    async webSocketClose(socket) {
        const sender = socket.deserializeAttachment();
        if (socket.readyState < 3) socket.close();
        if (!this.room) return;
        if (sender?.role === 'host') {
            await this.end('unavailable');
        } else if (sender?.role === 'viewer') {
            this.send(this.sockets('host')[0], { type: 'left', peer: sender.peer });
        } else {
            await this.scheduleAlarm();
        }
    }

    async webSocketError(socket) {
        await this.webSocketClose(socket);
    }
}
