(function () {
    'use strict';

    const KEY = /^[0-9a-f]{64}$/;
    const CONNECT_MS = 35_000;
    const CHUNK_BYTES = 16 * 1024;
    const BUFFER_BYTES = 512 * 1024;
    const STATE_BUFFER_BYTES = 2 * CHUNK_BYTES;
    const STATE_BYTES = 512 * 1024;
    const LIMITS = { media: 64 * 1024 * 1024, font: 10 * 1024 * 1024 };
    const MEDIA_MIME = /^(?:image\/(?:avif|bmp|gif|jpeg|png|webp)|video\/(?:mp4|ogg|quicktime|webm))$/;
    const FONT_MIME = /^(?:font\/(?:otf|ttf|woff2?)|application\/(?:font-woff|vnd\.ms-opentype|x-font-opentype|x-font-ttf|octet-stream))$/;
    const TERMINAL = new Set(['full', 'unavailable', 'revoked']);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    function keyIsValid(value) { return typeof value === 'string' && KEY.test(value); }

    function randomKey() {
        return Array.from(crypto.getRandomValues(new Uint8Array(32)), value =>
            value.toString(16).padStart(2, '0')).join('');
    }

    function serviceUrl(endpoint, path, socket = false) {
        const url = new URL(endpoint);
        const dev = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if (url.username || url.password || (url.protocol !== 'https:' && !(dev && url.protocol === 'http:'))) {
            throw new Error('Prompt sharing is not configured for this website.');
        }
        const result = new URL(path, url.origin);
        if (socket) result.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        return result.href;
    }

    function send(socket, message) {
        if (socket.readyState !== WebSocket.OPEN) throw new Error('The sharing connection closed.');
        socket.send(JSON.stringify(message));
    }

    function readMessage(data) {
        if (typeof data !== 'string') throw new Error('Invalid sharing message.');
        const message = JSON.parse(data);
        if (!message || typeof message !== 'object') throw new Error('Invalid sharing message.');
        return message;
    }

    function isHostCandidate(candidate) {
        if (typeof candidate !== 'string') return false;
        const fields = candidate.split(/\s+/);
        return fields[6] === 'typ' && fields[7] === 'host';
    }

    function localSdp(sdp) {
        return sdp.split(/\r?\n/).filter(line => !line.startsWith('a=candidate:') || isHostCandidate(line)).join('\r\n');
    }

    function createPeer(sendSignal, onFailure) {
        const pc = new RTCPeerConnection({ iceServers: [] });
        const candidates = [];
        let signals = Promise.resolve();
        pc.addEventListener('icecandidate', ({ candidate }) => {
            if (isHostCandidate(candidate?.candidate)) {
                try {
                    sendSignal({ type: 'ice', candidate: candidate.toJSON() });
                } catch {
                    onFailure();
                }
            }
        });
        pc.addEventListener('connectionstatechange', () => {
            if (pc.connectionState === 'failed') onFailure();
        });

        async function sendDescription(description) {
            await pc.setLocalDescription(description);
            const { type, sdp } = pc.localDescription;
            sendSignal({ type, sdp: localSdp(sdp) });
        }

        async function receive(data, expectedDescription) {
            if (data?.type === 'ice') {
                if (!isHostCandidate(data.candidate?.candidate)) return;
                if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
                else if (candidates.length < 64) candidates.push(data.candidate);
                return;
            }
            if (data?.type !== expectedDescription || typeof data.sdp !== 'string' || pc.remoteDescription) return;
            await pc.setRemoteDescription({ type: data.type, sdp: localSdp(data.sdp) });
            for (const candidate of candidates.splice(0)) await pc.addIceCandidate(candidate);
            if (data.type === 'offer') await sendDescription(await pc.createAnswer());
        }

        return {
            pc,
            async offer() { await sendDescription(await pc.createOffer()); },
            signal(data, expectedDescription) {
                signals = signals.then(() => receive(data, expectedDescription)).catch(onFailure);
            },
        };
    }

    function validAsset(role, mime, size) {
        const allowed = role === 'media' ? MEDIA_MIME : role === 'font' ? FONT_MIME : null;
        return Boolean(allowed && typeof mime === 'string' && allowed.test(mime)
            && Number.isSafeInteger(size) && size > 0 && size <= LIMITS[role]);
    }

    function assetIds(current) {
        return [current?.mediaAssetId, current?.fontAssetId].filter(keyIsValid);
    }

    function waitForBuffer(channel, limit = BUFFER_BYTES) {
        if (channel.readyState !== 'open') return Promise.reject(new Error('The viewer disconnected.'));
        if (channel.bufferedAmount < limit) return Promise.resolve();
        channel.bufferedAmountLowThreshold = limit / 2;
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(closed, CONNECT_MS);
            function cleanup() {
                clearTimeout(timeout);
                channel.removeEventListener('bufferedamountlow', drained);
                channel.removeEventListener('close', closed);
                channel.removeEventListener('error', closed);
            }
            function drained() { cleanup(); resolve(); }
            function closed() { cleanup(); reject(new Error('The viewer stopped receiving the prompt.')); }
            channel.addEventListener('bufferedamountlow', drained);
            channel.addEventListener('close', closed);
            channel.addEventListener('error', closed);
        });
    }

    async function sendAsset(channel, metadata, blob) {
        await waitForBuffer(channel);
        channel.send(JSON.stringify({ ...metadata, size: blob.size }));
        for (let offset = 0; offset < blob.size; offset += CHUNK_BYTES) {
            await waitForBuffer(channel);
            channel.send(await blob.slice(offset, offset + CHUNK_BYTES).arrayBuffer());
        }
    }

    async function sendState(channel, bytes) {
        channel.send(JSON.stringify({ type: 'state', size: bytes.byteLength }));
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
            if (channel.bufferedAmount >= BUFFER_BYTES) await waitForBuffer(channel);
            channel.send(bytes.subarray(offset, offset + CHUNK_BYTES));
        }
    }

    async function createHost({ endpoint, idToken, onEnded }) {
        if (typeof idToken !== 'string' || !idToken) throw new Error('Sign in before sharing.');
        const response = await fetch(serviceUrl(endpoint, '/rooms'), {
            method: 'POST',
            headers: { Authorization: `Bearer ${idToken}` },
            cache: 'no-store',
            redirect: 'error',
            signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) throw new Error('Could not create a sharing link. Try again.');
        const { room, hostKey, viewerKey } = await response.json();
        if (![room, hostKey, viewerKey].every(keyIsValid)) throw new Error('The sharing service sent an invalid response.');

        const ws = new WebSocket(serviceUrl(endpoint, `/rooms/${room}/socket`, true));
        const peers = new Map();
        const assets = new Map();
        let current = null;
        let frame = null;
        let stopped = false;
        let ready = false;
        let resolveJoin;
        let rejectJoin;
        const joined = new Promise((resolve, reject) => { resolveJoin = resolve; rejectJoin = reject; });
        const timeout = setTimeout(() => stop(false), 12_000);

        function dropPeer(id) {
            const peer = peers.get(id);
            if (!peer) return;
            peers.delete(id);
            peer.pc.close();
        }

        function stop(revoke) {
            if (stopped) return;
            stopped = true;
            clearTimeout(timeout);
            if (revoke && ws.readyState === WebSocket.OPEN) {
                try { send(ws, { type: 'revoke' }); } catch { /* A closed host also ends the room. */ }
            }
            if (ws.readyState < WebSocket.CLOSING) ws.close();
            for (const [id, peer] of peers) {
                if (revoke && peer.channel.readyState === 'open') {
                    try { peer.channel.send(JSON.stringify({ type: 'revoked' })); } catch { /* Signaling also ends the room. */ }
                    setTimeout(() => peer.pc.close(), 500);
                    peers.delete(id);
                } else dropPeer(id);
            }
            assets.clear();
            current = null;
            frame = null;
            if (!ready) rejectJoin(new Error('Could not connect to the sharing service. Try again.'));
            else if (!revoke) onEnded?.();
        }

        async function flush(id, peer) {
            if (peer.sending || peer.channel.readyState !== 'open') return;
            peer.sending = true;
            try {
                while (frame && frame !== peer.last && peers.get(id) === peer) {
                    const next = frame;
                    for (const [assetId, asset] of next.assets) {
                        if (peer.assets.has(assetId)) continue;
                        await sendAsset(peer.channel, { type: 'asset', assetId, role: asset.role, mime: asset.mime }, asset.blob);
                        peer.assets.set(assetId, asset.role);
                        // Match the two most recently transferred assets per role retained by the viewer.
                        const ids = [...peer.assets].filter(([, role]) => role === asset.role);
                        for (const [oldId] of ids.slice(0, -2)) peer.assets.delete(oldId);
                    }
                    // Wait before selecting the state so newer controls can replace it while the channel drains.
                    if (peer.channel.bufferedAmount >= STATE_BUFFER_BYTES) {
                        await waitForBuffer(peer.channel, STATE_BUFFER_BYTES);
                    }
                    const latest = frame;
                    if (!latest || peers.get(id) !== peer) break;
                    if ([...latest.assets.keys()].some(assetId => !peer.assets.has(assetId))) continue;
                    await sendState(peer.channel, latest.bytes);
                    peer.last = latest;
                }
            } catch {
                dropPeer(id);
            } finally {
                peer.sending = false;
            }
        }

        function addViewer(id) {
            if (typeof id !== 'string' || !id || peers.has(id) || peers.size >= 2) return;
            try {
                const peer = createPeer(data => send(ws, { type: 'signal', peer: id, data }), () => dropPeer(id));
                peer.channel = peer.pc.createDataChannel('eclyrics-prompt', { ordered: true });
                peer.assets = new Map();
                peers.set(id, peer);
                peer.channel.addEventListener('open', () => { void flush(id, peer); });
                peer.channel.addEventListener('close', () => dropPeer(id));
                peer.channel.addEventListener('error', () => dropPeer(id));
                void peer.offer().catch(() => dropPeer(id));
            } catch {
                dropPeer(id);
            }
        }

        ws.addEventListener('open', () => send(ws, { type: 'join', role: 'host', key: hostKey }));
        ws.addEventListener('error', () => stop(false));
        ws.addEventListener('close', () => stop(false));
        ws.addEventListener('message', event => {
            try {
                const message = readMessage(event.data);
                if (TERMINAL.has(message.type)) stop(false);
                else if (message.type === 'ready' && !ready) {
                    ready = true;
                    clearTimeout(timeout);
                    resolveJoin();
                } else if (ready && message.type === 'viewer') addViewer(message.peer);
                else if (message.type === 'left') dropPeer(message.peer);
                else if (message.type === 'signal') peers.get(message.peer)?.signal(message.data, 'answer');
            } catch {
                stop(false);
            }
        });
        await joined;

        return {
            room,
            viewerKey,
            publish(next) {
                if (stopped) throw new Error('The sharing connection closed.');
                const bytes = encoder.encode(JSON.stringify(next));
                if (bytes.byteLength > STATE_BYTES) throw new Error('This prompt is too large to share.');
                const referenced = new Map(assetIds(next).map(id => [id, assets.get(id)]));
                if ([...referenced.values()].some(asset => !asset)) throw new Error('A shared file is missing.');
                current = next;
                frame = { assets: referenced, bytes };
                for (const [id, peer] of peers) void flush(id, peer);
            },
            storeAsset(blob, role, mime) {
                if (stopped || !(blob instanceof Blob) || !validAsset(role, mime, blob.size)) {
                    throw new Error('This file type or size cannot be shared.');
                }
                const retained = assetIds(current);
                for (const [assetId, asset] of assets) {
                    if (asset.role === role && !retained.includes(assetId)) assets.delete(assetId);
                }
                const assetId = randomKey();
                assets.set(assetId, { blob, role, mime });
                return { assetId };
            },
            close() { stop(true); },
        };
    }

    function connectViewer({ endpoint, room, viewerKey }) {
        if (!keyIsValid(room) || !keyIsValid(viewerKey)) throw new Error('This sharing link is invalid.');
        const ws = new WebSocket(serviceUrl(endpoint, `/rooms/${room}/socket`, true));
        const connection = new EventTarget();
        const assets = new Map();
        let readyState = WebSocket.CONNECTING;
        let channel;
        let pending;
        let peer;
        const timeout = setTimeout(fail, CONNECT_MS);
        Object.defineProperties(connection, {
            readyState: { get: () => readyState },
            mediaUrl: { value: assetId => assets.get(assetId)?.url ?? null },
            close: { value: close },
        });

        function close() {
            if (readyState === WebSocket.CLOSED) return;
            readyState = WebSocket.CLOSED;
            clearTimeout(timeout);
            if (ws.readyState < WebSocket.CLOSING) ws.close();
            peer?.pc.close();
            pending = null;
            for (const { url } of assets.values()) URL.revokeObjectURL(url);
            assets.clear();
            connection.dispatchEvent(new Event('close'));
        }

        function fail() {
            if (readyState === WebSocket.CLOSED) return;
            connection.dispatchEvent(new Event('error'));
            close();
        }

        function emit(message) {
            connection.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
        }

        function beginFrame(data) {
            if (data === '{"type":"revoked"}') {
                emit({ type: 'revoked' });
                close();
                return;
            }
            if (pending || data.length > 512) throw new Error('Invalid shared frame.');
            const header = readMessage(data);
            const state = header.type === 'state' && Number.isSafeInteger(header.size) && header.size > 0 && header.size <= STATE_BYTES;
            const asset = header.type === 'asset' && keyIsValid(header.assetId) && !assets.has(header.assetId)
                && validAsset(header.role, header.mime, header.size);
            if (!state && !asset) throw new Error('Invalid shared frame.');
            pending = { header, chunks: [], received: 0 };
        }

        function applyChunk(data) {
            if (!pending || !(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > CHUNK_BYTES) {
                throw new Error('Invalid shared frame.');
            }
            const { header, chunks } = pending;
            pending.received += data.byteLength;
            if (pending.received > header.size || chunks.length >= Math.ceil(header.size / CHUNK_BYTES)) {
                throw new Error('Invalid shared frame size.');
            }
            chunks.push(data);
            if (pending.received < header.size) return;
            pending = null;
            if (header.type === 'asset') {
                const previous = [...assets].filter(([, asset]) => asset.role === header.role);
                for (const [assetId, { url }] of previous.slice(0, -1)) {
                    URL.revokeObjectURL(url);
                    assets.delete(assetId);
                }
                assets.set(header.assetId, { role: header.role, url: URL.createObjectURL(new Blob(chunks, { type: header.mime })) });
                return;
            }
            const bytes = new Uint8Array(header.size);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(new Uint8Array(chunk), offset);
                offset += chunk.byteLength;
            }
            const current = readMessage(decoder.decode(bytes));
            if (assetIds(current).some(id => !assets.has(id))) throw new Error('A shared file is missing.');
            emit({ type: 'prompt', current });
        }

        try {
            peer = createPeer(data => send(ws, { type: 'signal', data }), () => {
                // A host can close the peer connection before its signaling
                // socket delivers the terminal room event.
                if (readyState === WebSocket.OPEN) setTimeout(fail, 500);
                else fail();
            });
            peer.pc.addEventListener('datachannel', event => {
                if (channel || event.channel.label !== 'eclyrics-prompt') {
                    event.channel.close();
                    return;
                }
                channel = event.channel;
                channel.binaryType = 'arraybuffer';
                function open() {
                    if (readyState !== WebSocket.CONNECTING) return;
                    readyState = WebSocket.OPEN;
                    clearTimeout(timeout);
                    connection.dispatchEvent(new Event('open'));
                }
                channel.addEventListener('open', open);
                if (channel.readyState === 'open') open();
                channel.addEventListener('error', fail);
                // Let the signaling service deliver an explicit revocation if the sender closes both connections.
                channel.addEventListener('close', () => setTimeout(close, 500));
                channel.addEventListener('message', event => {
                    try {
                        if (typeof event.data === 'string') beginFrame(event.data);
                        else applyChunk(event.data);
                    } catch {
                        fail();
                    }
                });
            });
        } catch {
            queueMicrotask(fail);
        }

        ws.addEventListener('open', () => send(ws, { type: 'join', role: 'viewer', key: viewerKey }));
        ws.addEventListener('error', fail);
        ws.addEventListener('close', () => {
            if (readyState !== WebSocket.CLOSED) emit({ type: 'unavailable' });
            close();
        });
        ws.addEventListener('message', event => {
            try {
                const message = readMessage(event.data);
                if (TERMINAL.has(message.type)) {
                    emit(message);
                    close();
                } else if (message.type === 'signal') peer?.signal(message.data, 'offer');
            } catch {
                fail();
            }
        });
        return connection;
    }

    window.eclyricsPromptRTC = Object.freeze({ createHost, connectViewer });
})();
