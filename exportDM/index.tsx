/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Forms } from "@api/legacyUI";
import "./styles.css";

import { addHeaderBarButton, HeaderBarButton, removeHeaderBarButton } from "@api/HeaderBar";
import { ModalCloseButton, ModalContent, ModalHeader, ModalRoot, openModal } from "@utils/modal";
import definePlugin, { PluginNative } from "@utils/types";
import { ChannelStore, IconUtils, MessageStore, React, UserStore, useEffect, useState } from "@webpack/common";
import viewerHtml from "file://viewer.html";

const t = (s: string) => s;

// Desktop only: writes the viewer folder (index.html + data.js + media/) and downloads media from the main process.
const Native = (window as any).VencordNative?.pluginHelpers?.ExportDM as PluginNative<typeof import("./native")> | undefined;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function ExportIcon({ width = 20, height = 20 }: { width?: number; height?: number; }) {
    return (
        <svg aria-hidden="true" role="img" xmlns="http://www.w3.org/2000/svg" width={width} height={height} fill="none" viewBox="0 0 24 24">
            <path fill="currentColor" d="M13 16V5.41l3.3 3.3a1 1 0 1 0 1.4-1.42l-5-5a1 1 0 0 0-1.4 0l-5 5a1 1 0 0 0 1.4 1.42L11 5.4V16a1 1 0 1 0 2 0Z" />
            <path fill="currentColor" d="M4 15a1 1 0 0 1 1-1h2a1 1 0 1 0 0-2H5a3 3 0 0 0-3 3v4a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3v-4a3 3 0 0 0-3-3h-2a1 1 0 1 0 0 2h2a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-4Z" />
        </svg>
    );
}

type ExportFormat = "txt" | "json" | "html" | "csv" | "md";

interface RichMessage {
    id: string;
    timestamp: string;
    editedAt?: string;
    authorId: string;
    authorName: string;
    authorUsername?: string;
    authorAvatar: string | null;
    content: string;
    attachments: Array<{ url: string; filename: string; size: number; contentType: string; }>;
    embeds: Array<{ title?: string; description?: string; url?: string; image?: string; video?: string; type: string; }>;
    stickers: Array<{ name: string; id: string; }>;
    reactions: Array<{ emoji: string; count: number; }>;
    referencedMessage?: { id: string; authorName: string; content: string; };
    pinned: boolean;
    type: number;
    components: any[];
    deleted?: boolean;
    forwarded?: boolean;
}

function getToken(): string {
    try {
        const mod = (window as any).Vencord?.Webpack?.findByProps?.("getToken");
        return mod?.getToken?.() ?? "";
    } catch { return ""; }
}

async function getDeletedMessagesFromIDB(channelId: string): Promise<any[]> {
    try {
        const dbReq: IDBOpenDBRequest = indexedDB.open("MessageLoggerIDB", 1);
        const idb = await new Promise<IDBDatabase>((resolve, reject) => {
            dbReq.onsuccess = () => resolve(dbReq.result);
            dbReq.onerror = () => reject(dbReq.error);
            dbReq.onupgradeneeded = () => { dbReq.result.close(); reject(new Error("DB not initialized")); };
        });
        const tx = idb.transaction("messages", "readonly");
        const store = tx.objectStore("messages");
        const index = store.index("by_channel_id");
        const req = index.getAll(channelId);
        const records: any[] = await new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        idb.close();
        return records.filter(r => r.status === "DELETED" || r.status === "GHOST_PINGED");
    } catch { return []; }
}

// At most this many API requests in flight across every running export: past that Discord answers 429s.
const MAX_API_REQUESTS = 5;
let apiActive = 0;
const apiWaiting: (() => void)[] = [];
async function apiSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (apiActive >= MAX_API_REQUESTS) await new Promise<void>(r => apiWaiting.push(r));
    apiActive++;
    try { return await fn(); } finally {
        apiActive--;
        apiWaiting.shift()?.();
    }
}

// Goes as fast as Discord allows: waits on 429 / empty bucket and retries network/5xx errors
// instead of stopping the export halfway.
// The URL is relative on purpose: Canary/PTB run on canary./ptb.discord.com, and a 429 from another
// origin comes back without CORS headers, so the browser only reports "Failed to fetch".
async function apiGet(url: string, token: string): Promise<any> {
    const init: RequestInit = { headers: { Authorization: token } };
    for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
            res = await apiSlot(() => fetch(url, init));
        } catch (e) {
            // network error (or a rate limit the browser hid from us): back off and try again
            if (attempt >= 7) throw e;
            await sleep(Math.min(30000, 1500 * 2 ** attempt));
            continue;
        }
        if (res.status === 429) {
            const body = await res.json().catch(() => ({}));
            await sleep((Number(body.retry_after ?? res.headers.get("retry-after")) || 1) * 1000 + 100);
            continue;
        }
        if (res.status >= 500 && attempt < 4) { await sleep(1000 * (attempt + 1)); continue; }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (res.headers.get("x-ratelimit-remaining") === "0")
            await sleep((Number(res.headers.get("x-ratelimit-reset-after")) || 1) * 1000 + 50);
        return data;
    }
}

function mapEmbed(e: any) {
    const isGifv = e.type === "gifv";
    return {
        title: e.title, description: e.description, url: e.url,
        image: e.image?.proxy_url ?? e.image?.url ?? (isGifv ? undefined : e.thumbnail?.proxy_url ?? e.thumbnail?.url),
        video: isGifv ? (e.video?.proxy_url ?? e.video?.url) : undefined,
        type: e.type ?? "rich"
    };
}

function toRich(m: any): RichMessage {
    // A forwarded message has an empty content: what was forwarded (text, files, embeds) is in its snapshot.
    const snap = m.message_snapshots?.[0]?.message;
    const src = snap ?? m;
    return {
        id: m.id, timestamp: m.timestamp, editedAt: m.edited_timestamp ?? undefined,
        authorId: m.author.id, authorName: m.author.global_name ?? m.author.username, authorUsername: m.author.username,
        authorAvatar: m.author.avatar ?? null, content: src.content ?? "", forwarded: !!snap,
        attachments: (src.attachments ?? []).map((a: any) => ({ url: a.url, filename: a.filename, size: a.size, contentType: a.content_type ?? "application/octet-stream" })),
        embeds: (src.embeds ?? []).map(mapEmbed),
        stickers: (src.sticker_items ?? []).map((s: any) => ({ name: s.name, id: s.id })),
        reactions: (m.reactions ?? []).map((r: any) => ({ emoji: r.emoji.name ?? r.emoji.id, count: r.count })),
        referencedMessage: m.referenced_message ? { id: m.referenced_message.id, authorName: m.referenced_message.author?.global_name ?? m.referenced_message.author?.username ?? "Inconnu", content: m.referenced_message.content?.slice(0, 100) ?? "" } : undefined,
        pinned: m.pinned ?? false, type: m.type ?? 0, components: m.components ?? [], deleted: false
    };
}

const DISCORD_EPOCH = 1420070400000n;
const snowflakeAt = (ms: number) => ((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n);
const msOf = (id: string) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

// Each page needs the previous one's last id, so one cursor can't go faster than one request at a time
// (~3/s). Big conversations are cut into time slices (synthetic snowflakes) fetched by several cursors at once.
const SLICES = 16, PARALLEL = 4;

async function fetchAllMessages(channelId: string, token: string, onProgress: (n: number) => void, onBatch?: (msgs: RichMessage[]) => void): Promise<RichMessage[]> {
    const messageMap = new Map<string, RichMessage>();
    const base = `/api/v9/channels/${channelId}/messages?limit=100`;
    let failed = false;
    const add = (batch: any[]) => {
        if (failed) return;
        const rich = batch.map(toRich);
        for (const m of rich) messageMap.set(m.id, m);
        onBatch?.(rich);
        onProgress(messageMap.size);
    };

    const first: any[] = await apiGet(base, token);
    add(first);
    if (first.length === 100) {
        // slices go from the channel's creation to the oldest message already fetched
        const lo = msOf(channelId), hi = msOf(first[first.length - 1].id);
        const step = (hi - lo) / SLICES;
        const slices: { before: bigint; after: bigint; }[] = [];
        for (let k = 0; k < SLICES; k++) {
            slices.push({
                // +1 so a message sitting exactly on a boundary still lands in one slice (before is exclusive)
                before: k === 0 ? BigInt(first[first.length - 1].id) : snowflakeAt(hi - step * k) + 1n,
                after: k === SLICES - 1 ? 0n : snowflakeAt(hi - step * (k + 1))
            });
        }
        let next = 0;
        const worker = async () => {
            while (next < slices.length && !failed) {
                const { before, after } = slices[next++];
                let cursor = before;
                while (!failed) {
                    const batch: any[] = await apiGet(`${base}&before=${cursor}`, token);
                    const inSlice = batch.filter(m => BigInt(m.id) > after);
                    add(inSlice);
                    if (batch.length < 100 || inSlice.length < batch.length) break;
                    cursor = BigInt(batch[batch.length - 1].id);
                }
            }
        };
        try {
            await Promise.all(Array.from({ length: PARALLEL }, worker));
        } catch (e) {
            failed = true; // stop the other cursors: no stray progress after the error is shown
            throw e;
        }
    }

    try {
        const cached = MessageStore.getMessages?.(channelId);
        if (cached) {
            const raw = Array.isArray(cached) ? cached : (cached._array ?? (typeof cached.toArray === "function" ? cached.toArray() : Object.values(cached)));
            for (const m of raw as any[]) {
                if (m && (m.deleted || m.state === "DELETED" || m.mlDeleted)) {
                    messageMap.set(m.id, {
                        id: m.id, timestamp: m.timestamp instanceof Date ? m.timestamp.toISOString() : (m.timestamp || new Date().toISOString()),
                        editedAt: m.editedTimestamp instanceof Date ? m.editedTimestamp.toISOString() : (m.editedTimestamp || m.edited_timestamp),
                        authorId: m.author?.id, authorName: m.author?.globalName ?? m.author?.username ?? "Inconnu",
                        authorAvatar: m.author?.avatar ?? null, content: m.content ?? "",
                        attachments: (m.attachments ?? []).map((a: any) => ({ url: a.url, filename: a.filename, size: a.size, contentType: a.content_type ?? "application/octet-stream" })),
                        embeds: (m.embeds ?? []).map((e: any) => ({ title: e.title, description: e.description, url: e.url, image: e.image?.url ?? e.thumbnail?.url, type: e.type ?? "rich" })),
                        stickers: (m.sticker_items ?? m.stickers ?? []).map((s: any) => ({ name: s.name, id: s.id })),
                        reactions: (m.reactions ?? []).map((r: any) => ({ emoji: r.emoji?.name ?? r.emoji?.id, count: r.count })),
                        referencedMessage: m.messageReference ? { id: m.messageReference.message_id || m.messageReference.id || "0", authorName: "Inconnu", content: "" } : undefined,
                        pinned: m.pinned ?? false, type: m.type ?? 0, components: m.components ?? [], deleted: true
                    });
                }
            }
        }
    } catch (e) { console.error("[ExportDM] Cache error:", e); }

    try {
        const idbRecords = await getDeletedMessagesFromIDB(channelId);
        for (const record of idbRecords) {
            const m = record.message;
            if (!m || messageMap.has(record.message_id)) continue;
            messageMap.set(record.message_id, {
                id: record.message_id, timestamp: m.timestamp ?? new Date().toISOString(),
                editedAt: m.edited_timestamp ?? undefined, authorId: m.author?.id ?? "0",
                authorName: m.author?.global_name ?? m.author?.globalName ?? m.author?.username ?? "Inconnu",
                authorAvatar: m.author?.avatar ?? null, content: m.content ?? "",
                attachments: (m.attachments ?? []).map((a: any) => ({ url: a.url ?? a.oldUrl ?? "", filename: a.filename ?? "file", size: a.size ?? 0, contentType: a.content_type ?? "application/octet-stream" })),
                embeds: (m.embeds ?? []).map((e: any) => ({ title: e.title, description: e.description, url: e.url, image: e.image?.url ?? e.thumbnail?.url, type: e.type ?? "rich" })),
                stickers: (m.sticker_items ?? m.stickerItems ?? []).map((s: any) => ({ name: s.name, id: s.id })),
                reactions: (m.reactions ?? []).map((r: any) => ({ emoji: r.emoji?.name ?? r.emoji?.id, count: r.count })),
                referencedMessage: m.referenced_message ? { id: m.referenced_message.id ?? m.referenced_message.message_id ?? "0", authorName: m.referenced_message.author?.username ?? "Inconnu", content: (m.referenced_message.content ?? "").slice(0, 100) } : undefined,
                pinned: m.pinned ?? false, type: m.type ?? 0, components: m.components ?? [], deleted: true
            });
        }
    } catch (e) { console.error("[ExportDM] IDB error:", e); }

    return Array.from(messageMap.values()).sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

function getMediaType(url: string, ct: string): "image" | "video" | "audio" | "file" {
    if (ct.startsWith("image/") || /\.(jpg|jpeg|png|gif|webp|avif|svg)(\?|$)/i.test(url)) return "image";
    if (ct.startsWith("video/") || /\.(mp4|webm|mov|avi|mkv)(\?|$)/i.test(url)) return "video";
    if (ct.startsWith("audio/") || /\.(mp3|ogg|wav|flac|m4a)(\?|$)/i.test(url)) return "audio";
    return "file";
}

function formatSize(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildTxt(messages: RichMessage[], channelName: string): string {
    const lines = [`=== Export DMs — ${channelName} ===`, `Exported on ${new Date().toLocaleString()}`, `Total: ${messages.length} messages`, ""];
    for (const m of messages) {
        const d = new Date(m.timestamp).toLocaleString();
        if (m.referencedMessage) lines.push(`  > [${m.referencedMessage.authorName}]: ${m.referencedMessage.content}`);
        lines.push(`[${d}]${m.editedAt ? " (edited)" : ""} ${m.authorName}: ${m.forwarded ? "[transféré] " : ""}${m.content}`);
        for (const a of m.attachments) lines.push(`  [${getMediaType(a.url, a.contentType).toUpperCase()}] ${a.filename} (${formatSize(a.size)}) — ${a.url}`);
        for (const e of m.embeds) { if (e.url) lines.push(`  [LIEN] ${e.title ?? "Embed"}: ${e.url}`); }
        for (const s of m.stickers) lines.push(`  [STICKER] ${s.name}`);
        if (m.reactions.length) lines.push(`  ${m.reactions.map(r => `${r.emoji} x${r.count}`).join(" ")}`);
    }
    return lines.join("\n");
}

function buildJson(messages: RichMessage[], channelName: string): string {
    return JSON.stringify({ channel: channelName, exported: new Date().toISOString(), count: messages.length, messages }, null, 2);
}

function buildCsv(messages: RichMessage[]): string {
    const esc = (s: string) => `"${String(s ?? "").replace(/"/g, '""')}"`;
    const rows = [["ID", "Timestamp", "EditedAt", "AuthorID", "AuthorName", "Content", "Attachments", "Embeds", "Stickers", "Reactions", "ReplyTo", "Pinned"]];
    for (const m of messages) {
        rows.push([m.id, m.timestamp, m.editedAt ?? "", m.authorId, m.authorName, m.content,
            m.attachments.map(a => a.url).join("|"), m.embeds.map(e => e.url ?? e.title ?? "").join("|"),
            m.stickers.map(s => s.name).join("|"), m.reactions.map(r => `${r.emoji}:${r.count}`).join("|"),
            m.referencedMessage?.id ?? "", m.pinned ? "yes" : "no"]);
    }
    return rows.map(r => r.map(esc).join(",")).join("\n");
}

function buildMd(messages: RichMessage[], channelName: string): string {
    const lines = [`# Export DMs — ${channelName}`, `> Exported on ${new Date().toLocaleString()} · **${messages.length} messages**`, ""];
    for (const m of messages) {
        const d = new Date(m.timestamp).toLocaleString();
        if (m.referencedMessage) lines.push(`> **${m.referencedMessage.authorName}**: ${m.referencedMessage.content}`);
        lines.push(`**${m.authorName}** — *${d}*${m.editedAt ? " (edited)" : ""}${m.pinned ? " [pinned]" : ""}${m.forwarded ? " *↪ transféré*" : ""}`);
        if (m.content) lines.push(m.content);
        for (const a of m.attachments) lines.push(`[${a.filename}](${a.url}) *(${formatSize(a.size)})*`);
        for (const e of m.embeds) { if (e.url) lines.push(`[${e.title ?? "Lien"}](${e.url})`); }
        for (const s of m.stickers) lines.push(`*Sticker: ${s.name}*`);
        if (m.reactions.length) lines.push(m.reactions.map(r => `${r.emoji} \`${r.count}\``).join(" "));
        lines.push("");
    }
    return lines.join("\n");
}

function buildHtml(messages: RichMessage[], channelName: string): string {
    const rows = messages.map(m => {
        const d = new Date(m.timestamp).toLocaleString();
        const edited = m.editedAt ? `<span class="edited">(edited)</span>` : "";
        const pinned = m.pinned ? `<span class="pin">[pinned]</span>` : "";
        const avatarUrl = m.authorAvatar
            ? IconUtils.getUserAvatarURL({ id: m.authorId, avatar: m.authorAvatar } as any, false, 32)
            : IconUtils.getDefaultAvatarURL(m.authorId);
        const replyHtml = m.referencedMessage
            ? `<div class="reply"><b>${m.referencedMessage.authorName}</b>: ${m.referencedMessage.content.replace(/</g, "&lt;")}</div>` : "";
        const mediaHtml = m.attachments.map(a => {
            const mtype = getMediaType(a.url, a.contentType);
            if (mtype === "image") return `<div class="media"><img src="${a.url}" alt="${a.filename}" loading="lazy"><div class="media-name">${a.filename} (${formatSize(a.size)})</div></div>`;
            if (mtype === "video") return `<div class="media"><video src="${a.url}" controls preload="none"></video><div class="media-name">${a.filename}</div></div>`;
            if (mtype === "audio") return `<div class="media"><audio src="${a.url}" controls></audio><div class="media-name">${a.filename}</div></div>`;
            return `<div class="attachment"><a href="${a.url}" target="_blank">${a.filename}</a> <span class="size">${formatSize(a.size)}</span></div>`;
        }).join("");
        const embedHtml = m.embeds.map(e => {
            let html = `<div class="embed">`;
            if (e.title) html += `<div class="embed-title">${e.title.replace(/</g, "&lt;")}</div>`;
            if (e.description) html += `<div class="embed-desc">${e.description.slice(0, 300).replace(/</g, "&lt;")}</div>`;
            if (e.image) html += `<img src="${e.image}" class="embed-img" loading="lazy">`;
            if (e.url) html += `<a href="${e.url}" target="_blank" class="embed-url">${e.url}</a>`;
            return html + "</div>";
        }).join("");
        const stickerHtml = m.stickers.map(s => `<span class="sticker">${s.name}</span>`).join("");
        const reactHtml = m.reactions.length ? `<div class="reactions">${m.reactions.map(r => `<span class="reaction">${r.emoji} ${r.count}</span>`).join("")}</div>` : "";
        const content = m.content ? `<div class="content">${m.content.replace(/</g, "&lt;").replace(/\n/g, "<br>")}</div>` : "";
        const msgClass = m.deleted ? "msg deleted" : "msg";
        return `<div class="${msgClass}">${replyHtml}<div class="msg-header"><img src="${avatarUrl}" class="avatar"><span class="author">${m.authorName}</span><span class="ts">${d}</span>${edited}${pinned}</div>${content}${mediaHtml}${embedHtml}${stickerHtml}${reactHtml}</div>`;
    }).join("");

    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Export DMs — ${channelName}</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{background:#1e1f22;color:#dbdee1;font-family:system-ui,sans-serif;padding:20px;max-width:900px;margin:0 auto}h1{color:#5865f2;margin-bottom:4px}.meta{color:#949ba4;font-size:13px;margin-bottom:24px}.msg.deleted{background-color:rgba(240,71,71,0.1);border-left:2px solid #f04747}.msg{padding:10px 12px;border-radius:4px;margin-bottom:2px}.msg:hover{background:rgba(255,255,255,0.04)}.msg-header{display:flex;align-items:center;gap:8px;margin-bottom:4px}.avatar{width:32px;height:32px;border-radius:50%}.author{font-weight:700;color:#f2f3f5;font-size:14px}.ts{font-size:11px;color:#949ba4;margin-left:4px}.edited,.pin{font-size:10px;color:#949ba4;margin-left:4px}.reply{font-size:12px;color:#949ba4;padding:4px 8px;border-left:3px solid #4f545c;margin-bottom:6px;background:rgba(255,255,255,0.03)}.content{font-size:14px;line-height:1.5;color:#dbdee1;white-space:pre-wrap;word-break:break-word;margin-bottom:4px}.media{margin:6px 0}.media img,.media video{max-width:400px;max-height:300px;border-radius:8px;display:block}.media-name{font-size:11px;color:#949ba4;margin-top:2px}.attachment{padding:6px 10px;background:rgba(0,0,0,0.2);border-radius:4px;margin:4px 0;display:inline-block}.attachment a{color:#00aff4;text-decoration:none}.embed{border-left:4px solid #5865f2;background:rgba(255,255,255,0.04);border-radius:0 4px 4px 0;padding:8px 12px;margin:6px 0}.embed-title{font-weight:700;color:#00aff4;margin-bottom:4px}.embed-desc{font-size:13px;color:#dbdee1}.embed-img{max-width:300px;border-radius:4px;margin-top:6px}.embed-url{font-size:12px;color:#00aff4;display:block;margin-top:4px;text-decoration:none}.sticker{font-size:12px;color:#b5bac1;background:rgba(255,255,255,0.06);border-radius:4px;padding:2px 6px;margin:2px}.reactions{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.reaction{background:rgba(255,255,255,0.08);border-radius:8px;padding:2px 8px;font-size:12px}audio{width:300px;margin-top:4px}</style>
</head><body><h1>${channelName}</h1><p class="meta">Exported on ${new Date().toLocaleString()} · ${messages.length} messages</p>${rows}</body></html>`;
}

const MEDIA_KIND = { image: "i", video: "v", audio: "a", file: "f" } as const;
const safeFile = (s: string) => s.replace(/[^\w.-]+/g, "_").slice(-80) || "file";
/** 64-bit FNV-1a of a URL as 16 hex chars: stable file names for embed media. */
function urlHash(s: string) {
    let h = 0xcbf29ce484222325n;
    for (let i = 0; i < s.length; i++) h = ((h ^ BigInt(s.charCodeAt(i))) * 0x100000001b3n) & 0xffffffffffffffffn;
    return h.toString(16).padStart(16, "0");
}
const extOf = (s: string, fallback: string) => /\.([a-z0-9]{2,5})(?:$|[?#])/i.exec(s)?.[1].toLowerCase() ?? fallback;

/**
 * Media of one export. Files are queued in the main process as soon as their message is known
 * (while the rest of the conversation is still being fetched), and each URL is downloaded once.
 */
class MediaPipe {
    readonly jobId = Math.random().toString(36).slice(2);
    private dir: Promise<string> | null = null;
    private byUrl = new Map<string, string>();
    private pending: { url: string; file: string; }[] = [];
    private chain: Promise<void> = Promise.resolve();
    private timer: any = null;

    constructor(readonly title: string, readonly channelId: string, private enabled: boolean, private embeds: boolean) { }

    getDir() { return this.dir ??= Native!.createExportDir(this.title, this.channelId); }

    /** Returns the path the file will have in the export (or the URL itself when media is not saved). */
    local(url: string | undefined, file: string) {
        if (!url || !this.enabled || !/^https?:/.test(url)) return url;
        const known = this.byUrl.get(url);
        if (known) return known;
        this.byUrl.set(url, file);
        this.pending.push({ url, file });
        this.timer ??= setTimeout(() => this.flush(), 150);
        return file;
    }

    attachment(m: RichMessage, k: number) { const a = m.attachments[k]; return this.local(a.url, `media/${m.id}_${k}_${safeFile(a.filename)}`)!; }
    // named after the URL (not arrival order, which varies with parallel cursors) so a resumed export maps the same files
    embedImage(url: string, fallbackExt: string) { return this.local(url, `media/emb_${urlHash(url)}.${extOf(url, fallbackExt)}`)!; }

    queueMessages(msgs: RichMessage[]) {
        if (!this.enabled) return;
        for (const m of msgs) {
            m.attachments.forEach((_, k) => this.attachment(m, k));
            if (this.embeds) for (const e of m.embeds) {
                if (e.image) this.embedImage(e.image, "png");
                if (e.video) this.embedImage(e.video, "mp4");
            }
        }
    }

    private flush() {
        clearTimeout(this.timer);
        this.timer = null;
        const items = this.pending.splice(0);
        if (items.length) this.chain = this.chain.then(async () => Native!.enqueueDownloads(this.jobId, await this.getDir(), items, 16));
        return this.chain;
    }

    progress() { return Native!.downloadProgress(this.jobId); }

    async finish() {
        await this.flush();
        return Native!.finishDownloads(this.jobId);
    }
}

/**
 * Exports one conversation as the offline Discord-style viewer:
 * Downloads\DM_<name>\index.html + data.js (window.DATA) + media\ (every file downloaded now,
 * because Discord attachment links expire ~24h after they are fetched).
 */
async function exportViewer(messages: RichMessage[], title: string, pipe: MediaPipe, onProgress: (s: string) => void): Promise<{ dir: string; kept: number; }> {
    const native = Native!;
    const authors: { id: string; name: string; names: string[]; av?: string; }[] = [];
    const authorIdx = new Map<string, number>();
    const lastAvatar = new Map<string, string>();
    const authorOf = (m: RichMessage) => {
        let i = authorIdx.get(m.authorId);
        if (i === undefined) {
            i = authors.length;
            authorIdx.set(m.authorId, i);
            authors.push({ id: m.authorId, name: m.authorName, names: [] });
        }
        const au = authors[i];
        au.name = m.authorName; // messages are sorted oldest → newest: keep the latest name and avatar
        for (const n of [m.authorName, m.authorUsername]) if (n && !au.names.includes(n)) au.names.push(n);
        if (m.authorAvatar) lastAvatar.set(m.authorId, m.authorAvatar);
        return i;
    };

    const msgs = messages.map(m => {
        const o: any = { a: authorOf(m), t: Math.floor(new Date(m.timestamp).getTime() / 1000) };
        if (m.content) o.c = m.content;
        if (m.referencedMessage) o.rp = [m.referencedMessage.authorName, m.referencedMessage.content];
        if (m.attachments.length) o.at = m.attachments.map((a, k) => (
            { k: MEDIA_KIND[getMediaType(a.url, a.contentType)], f: pipe.attachment(m, k), n: `${a.filename} (${formatSize(a.size)})` }
        ));
        if (m.embeds.length) o.em = m.embeds.map(e => {
            const r: any = {};
            if (e.title) r.ti = e.title;
            if (e.description) r.d = e.description;
            if (e.url) r.u = e.url;
            if (e.image) r.i = pipe.embedImage(e.image, "png");
            if (e.video) r.v = pipe.embedImage(e.video, "mp4");
            return r;
        });
        if (m.stickers.length) o.st = m.stickers.map(s => s.name);
        if (m.reactions.length) o.re = m.reactions.map(r => `${r.emoji} ${r.count}`);
        if (m.editedAt) o.ed = 1;
        if (m.pinned) o.pin = 1;
        if (m.deleted) o.del = 1;
        if (m.forwarded) o.fw = 1;
        return o;
    });

    // the latest avatar: old avatar hashes can be gone from the CDN
    for (const au of authors) {
        const hash = lastAvatar.get(au.id);
        if (!hash) continue;
        const ext = hash.startsWith("a_") ? "gif" : "webp";
        au.av = pipe.local(`https://cdn.discordapp.com/avatars/${au.id}/${hash}.${ext}?size=128`, `media/av_${au.id}.${ext}`);
    }

    const tick = setInterval(async () => {
        const p = await pipe.progress();
        onProgress(`médias ${p.done}/${p.total}…`);
    }, 700);
    let missing: string[];
    try { missing = await pipe.finish(); } finally { clearInterval(tick); }

    // The folder is named after the conversation; an old export there (without channel id) may belong to
    // another conversation with the same name: then it is left untouched and the next free folder is used.
    const mediaDir = await pipe.getDir();
    let dir = mediaDir, kept: number;
    const others: string[] = [];
    while ((kept = mergePreviousExport(await native.readExportData(dir), pipe.channelId, authors, authorIdx, msgs, missing)) < 0) {
        others.push(dir);
        dir = await native.createExportDir(title, pipe.channelId, others);
    }
    if (dir !== mediaDir) {
        const files = new Set<string>();
        for (const o of msgs) {
            for (const a of o.at ?? []) if (a.f) files.add(a.f);
            for (const e of o.em ?? []) for (const f of [e.i, e.v]) if (f) files.add(f);
        }
        for (const au of authors) if (au.av) files.add(au.av);
        await native.copyFiles(mediaDir, dir, [...files].filter(f => f.startsWith("media/")));
    }
    // "ch" first: the main process reads it from the start of the file to recognise the conversation
    await native.writeTextFile(dir, "data.js", "window.DATA=" + JSON.stringify({ ch: pipe.channelId, title, authors, msgs, missing }) + ";");
    await native.writeTextFile(dir, "index.html", viewerHtml);
    return { dir, kept };
}

/**
 * Updating an existing export: every message of the previous data.js that Discord no longer returns
 * (deleted since) is kept, marked deleted, with its media already on disk. Messages are matched by
 * author + second, so edited messages are not counted twice. Returns how many were kept, or -1 when
 * the old export is another conversation (other channel id, or for old exports without one: not a
 * single message in common), in which case nothing is changed.
 */
function mergePreviousExport(oldRaw: string | null, channelId: string, authors: any[], authorIdx: Map<string, number>, msgs: any[], missing: string[]) {
    if (!oldRaw) return 0;
    let old: any;
    try { old = JSON.parse(oldRaw.slice(oldRaw.indexOf("{"), oldRaw.lastIndexOf("}") + 1)); } catch { return 0; }
    if (old.ch && old.ch !== channelId) return -1;

    const fresh = new Map<string, number>();
    for (const o of msgs) {
        const k = authors[o.a].id + "|" + o.t;
        fresh.set(k, (fresh.get(k) ?? 0) + 1);
    }
    const oldMsgs: any[] = old.msgs ?? [];
    if (!old.ch && oldMsgs.length && msgs.length && !oldMsgs.some(om => fresh.has(old.authors?.[om.a]?.id + "|" + om.t)))
        return -1;

    const oldMissing = new Set<string>(old.missing ?? []);
    let kept = 0;
    for (const om of oldMsgs) {
        const oa = old.authors?.[om.a];
        if (!oa) continue;
        const k = oa.id + "|" + om.t;
        const n = fresh.get(k) ?? 0;
        if (n > 0) { fresh.set(k, n - 1); continue; }
        let ai = authorIdx.get(oa.id);
        if (ai === undefined) {
            ai = authors.length;
            authorIdx.set(oa.id, ai);
            authors.push({ id: oa.id, name: oa.name, names: oa.names ?? [oa.name], av: oa.av });
        }
        msgs.push({ ...om, a: ai, del: 1 });
        kept++;
        for (const f of [...(om.at ?? []).map((a: any) => a.f), ...(om.em ?? []).flatMap((e: any) => [e.i, e.v])])
            if (f && oldMissing.has(f) && !missing.includes(f)) missing.push(f);
    }
    if (kept) msgs.sort((x, y) => x.t - y.t);
    return kept;
}

function downloadFile(content: string, filename: string, mime: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename; a.click();
    URL.revokeObjectURL(url);
}

function SearchIcon() {
    return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" style={{ opacity: 0.5, flexShrink: 0 }}>
            <path d="M21.71 20.29l-5.01-5.01A7.94 7.94 0 0 0 18 10a8 8 0 1 0-8 8 7.94 7.94 0 0 0 5.28-1.3l5.01 5.01a1 1 0 0 0 1.42-1.42ZM4 10a6 6 0 1 1 6 6 6 6 0 0 1-6-6Z" />
        </svg>
    );
}

// One row of the conversation list. `keys` is what the search looks in: display name, @username, IDs.
function channelEntry(c: any) {
    const users = (c.recipients ?? c.recipient_ids ?? []).map((r: any) => typeof r === "string" ? UserStore.getUser?.(r) ?? { id: r } : r);
    let name = c.name ?? "";
    let avatar: string | null = null;
    let recipientId: string | undefined;
    if (c.type === 1 && users[0]) {
        name ||= users[0].globalName ?? users[0].global_name ?? users[0].username ?? users[0].id;
        avatar = users[0].avatar ?? null;
        recipientId = users[0].id;
    }
    if (!name && c.type === 3) name = users.map((u: any) => u.globalName ?? u.global_name ?? u.username ?? u.id).join(", ");
    const keys = [name, c.id, ...users.flatMap((u: any) => [u.id, u.username, u.globalName ?? u.global_name])]
        .filter(Boolean).join(" ").toLowerCase();
    return { id: c.id, type: c.type, name, icon: c.icon ?? null, recipientId, avatar, keys };
}

function ExportDMModal({ rootProps }: { rootProps: any; }) {
    const [channels, setChannels] = useState<any[]>([]);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [format, setFormat] = useState<ExportFormat>("html");
    const [status, setStatus] = useState<"idle" | "fetching" | "done" | "error">("idle");
    const [progress, setProgress] = useState("");
    const [includeMedia, setIncludeMedia] = useState(true);
    const [includeEmbeds, setIncludeEmbeds] = useState(true);
    const [includeReactions, setIncludeReactions] = useState(true);
    const [search, setSearch] = useState("");
    const [lastDir, setLastDir] = useState<string | null>(null);

    useEffect(() => {
        try {
            const raw = ChannelStore.getSortedPrivateChannels?.() ?? {};
            const list = (Array.isArray(raw) ? raw : Object.values(raw))
                .filter((c: any) => c.type === 1 || c.type === 3)
                .map((c: any) => channelEntry(c));
            setChannels(list);
        } catch (e) { console.error("[ExportDM]", e); }
    }, []);

    // ID typed in the search that the list doesn't know: ask Discord whether it is a user or a channel
    // (reading a channel by id never opens it; a user id only helps when the DM with them is open)
    const [lookup, setLookup] = useState<string>("");
    async function lookupId(id: string) {
        const token = getToken();
        if (!token) return;
        setLookup("Recherche…");
        let entry: any = null;
        try {
            const c = ChannelStore.getChannel?.(id) ?? await apiGet(`/api/v9/channels/${id}`, token).catch(() => null);
            if (c?.id && (c.type === 1 || c.type === 3)) entry = channelEntry(c);
            else {
                const u = UserStore.getUser?.(id) ?? await apiGet(`/api/v9/users/${id}`, token).catch(() => null);
                if (u?.id) {
                    const dmId = ChannelStore.getDMFromUserId?.(u.id);
                    if (dmId) entry = channelEntry(ChannelStore.getChannel(dmId));
                    else {
                        setLookup(`DM fermé avec ${u.globalName ?? u.global_name ?? u.username} : colle l'ID du salon (pas celui de la personne)`);
                        return;
                    }
                }
            }
        } catch { }
        if (!entry) { setLookup(`Aucun DM ni utilisateur avec l'ID ${id}`); return; }
        setLookup("");
        setChannels(prev => prev.some(c => c.id === entry.id) ? prev : [entry, ...prev]);
        setSelected(prev => new Set(prev).add(entry.id));
    }

    // Never opens a DM: only channels whose id is known (open DMs, or a channel id pasted in the search).
    async function exportOne(ch: any, token: string, report: (s: string) => void) {
        const name = ch.name || `DM ${ch.id.slice(-4)}`;
        const t0 = performance.now();
        // viewer export: media start downloading as soon as their message is fetched
        const pipe = format === "html" && Native ? new MediaPipe(name, ch.id, includeMedia, includeEmbeds) : null;
        let fetched = 0, media = "";
        const show = () => report(`${fetched} messages…${media}`);
        const tick = pipe && includeMedia ? setInterval(async () => {
            const p = await pipe.progress();
            if (p.total) { media = ` · médias ${p.done}/${p.total}`; show(); }
        }, 700) : null;
        let msgs: RichMessage[];
        try {
            msgs = await fetchAllMessages(ch.id, token, n => { fetched = n; show(); }, pipe ? b => pipe.queueMessages(b) : undefined);
        } catch (e) {
            await pipe?.finish(); // don't leave downloads running for a failed export
            throw e;
        } finally {
            if (tick) clearInterval(tick);
        }
        if (!msgs.length) { report("aucun message"); return null; }
        if (!includeEmbeds) msgs = msgs.map(m => ({ ...m, embeds: [] }));
        if (!includeReactions) msgs = msgs.map(m => ({ ...m, reactions: [] }));

        if (pipe) {
            const { dir, kept } = await exportViewer(msgs, name, pipe, s => report(`${msgs.length} messages, ${s}`));
            report(`✓ ${msgs.length} messages en ${((performance.now() - t0) / 1000).toFixed(1)} s`
                + (kept ? ` (+${kept} supprimés depuis, gardés de l'ancien export)` : ""));
            return dir;
        }

        if (!includeMedia) msgs = msgs.map(m => ({ ...m, attachments: [] }));
        const safeName = name.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40) || "DM";
        const date = new Date().toISOString().slice(0, 10);
        let content: string; let ext: string; let mime: string;
        switch (format) {
            case "json": content = buildJson(msgs, name); ext = "json"; mime = "application/json"; break;
            case "csv": content = buildCsv(msgs); ext = "csv"; mime = "text/csv"; break;
            case "md": content = buildMd(msgs, name); ext = "md"; mime = "text/markdown"; break;
            case "txt": content = buildTxt(msgs, name); ext = "txt"; mime = "text/plain"; break;
            default: content = buildHtml(msgs, name); ext = "html"; mime = "text/html"; break;
        }
        downloadFile(content, `DM_${safeName}_${date}.${ext}`, mime);
        report(`✓ ${msgs.length} messages en ${((performance.now() - t0) / 1000).toFixed(1)} s`);
        return null;
    }

    async function doExport() {
        if (selected.size === 0) return;
        const token = getToken();
        if (!token) { setStatus("error"); setProgress(t("Token not found")); return; }
        setStatus("fetching");
        setLastDir(null);
        const sel = channels.filter(c => selected.has(c.id));

        // Each DM has its own rate-limit bucket, so a few run side by side.
        const lines = new Map<string, string>(sel.map(c => [c.id, "en attente"]));
        const show = () => setProgress(sel.map(c => `${c.name || `DM ${c.id.slice(-4)}`} : ${lines.get(c.id)}`).join("\n"));
        show();
        let next = 0, failed = 0, dir: string | null = null;
        const worker = async () => {
            while (next < sel.length) {
                const ch = sel[next++];
                const report = (s: string) => { lines.set(ch.id, s); show(); };
                try {
                    dir = (await exportOne(ch, token, report)) ?? dir;
                } catch (e: any) {
                    failed++;
                    report(`✗ erreur : ${e?.message ?? e}`);
                    console.error("[ExportDM]", ch.id, e);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(3, sel.length) }, worker));
        setLastDir(dir);
        setStatus(failed === sel.length ? "error" : "done");
    }

    const toggleSelected = (id: string) => {
        const next = new Set(selected);
        if (next.has(id)) next.delete(id); else next.add(id);
        setSelected(next);
    };

    const FORMATS: Array<{ key: ExportFormat; label: string; desc: string; }> = [
        { key: "html", label: "HTML", desc: Native ? "Offline viewer, media saved locally" : "Web page with images/videos" },
        { key: "txt", label: "TXT", desc: "Plain text" },
        { key: "md", label: "MD", desc: "Markdown" },
        { key: "json", label: "JSON", desc: "Full structured" },
        { key: "csv", label: "CSV", desc: "Spreadsheet" },
    ];

    function getChAvatar(c: any) {
        if (c.type === 1 && c.recipientId && c.avatar)
            return IconUtils.getUserAvatarURL({ id: c.recipientId, avatar: c.avatar } as any, false, 32);
        return null;
    }

    const q = search.trim().toLowerCase().replace(/^@/, "");
    const filtered = q ? channels.filter(c => c.keys.includes(q)) : channels;
    const unknownId = /^\d{17,20}$/.test(q) && !filtered.length;
    useEffect(() => setLookup(""), [q]);

    return (
        <ModalRoot {...rootProps} size="medium">
            <ModalHeader separator={false}>
                <Forms.FormTitle tag="h4" style={{ margin: 0, display: "flex", alignItems: "center", gap: 8, color: "#fff" }}>
                    <ExportIcon width={16} height={16} /> Export DMs
                </Forms.FormTitle>
                <ModalCloseButton onClick={rootProps.onClose} />
            </ModalHeader>
            <ModalContent className="edm-content">
                <div className="edm-search-bar">
                    <SearchIcon />
                    <input className="edm-search-input" type="text" placeholder="Search for a friend or a DM..."
                        value={search} onChange={e => setSearch(e.currentTarget.value)} autoFocus />
                    {search && <button className="edm-search-clear" onClick={() => setSearch("")}>✕</button>}
                </div>

                <Forms.FormTitle tag="h5" className="edm-label">CHOOSE A CONVERSATION</Forms.FormTitle>
                <div className="edm-channel-list">
                    {unknownId && (
                        <div className="edm-channel-row" onClick={() => !lookup && lookupId(q)}>
                            <div className="edm-avatar-placeholder">#</div>
                            <span className="edm-channel-name">{lookup || `Trouver l'ID ${q}`}</span>
                        </div>
                    )}
                    {filtered.length === 0 && !unknownId && (
                        <div className="edm-empty">{search ? `No results for "${search}"` : "No DMs found"}</div>
                    )}
                    {filtered.map(c => {
                        const av = getChAvatar(c);
                        const isSel = selected.has(c.id);
                        return (
                            <div key={c.id} className={`edm-channel-row ${isSel ? "edm-channel-row--selected" : ""}`} onClick={() => toggleSelected(c.id)}>
                                {av
                                    ? <img src={av} className="edm-avatar" alt="" />
                                    : <div className="edm-avatar-placeholder">{c.type === 3 ? "G" : (c.name?.[0] ?? "?")}</div>
                                }
                                <span className="edm-channel-name">{c.name || `DM ${c.id.slice(-4)}`}</span>
                                {isSel && <span className="edm-check">✓</span>}
                            </div>
                        );
                    })}
                </div>

                <div className="edm-options-row">
                    <label className="edm-option">
                        <input type="checkbox" checked={includeMedia} onChange={e => setIncludeMedia(e.target.checked)} />
                        <span>Images / Videos / Audio</span>
                    </label>
                    <label className="edm-option">
                        <input type="checkbox" checked={includeEmbeds} onChange={e => setIncludeEmbeds(e.target.checked)} />
                        <span>Links / Embeds</span>
                    </label>
                    <label className="edm-option">
                        <input type="checkbox" checked={includeReactions} onChange={e => setIncludeReactions(e.target.checked)} />
                        <span>Reactions</span>
                    </label>
                </div>

                <Forms.FormTitle tag="h5" className="edm-label">EXPORT FORMAT</Forms.FormTitle>
                <div className="edm-format-row">
                    {FORMATS.map(f => (
                        <button key={f.key} className={`edm-format-btn ${format === f.key ? "edm-format-btn--active" : ""}`}
                            onClick={() => setFormat(f.key)} title={f.desc}>
                            <span className="edm-fmt-key">{f.label}</span>
                            <span className="edm-fmt-desc">{f.desc}</span>
                        </button>
                    ))}
                </div>

                {status !== "idle" && <div className={`edm-status edm-status--${status}`} style={{ whiteSpace: "pre-line" }}>{progress}</div>}
                {status === "done" && lastDir && Native && (
                    <button className="edm-export-btn" style={{ marginBottom: 8 }}
                        onClick={() => Native.openPath(selected.size === 1 ? `${lastDir}\\index.html` : lastDir.replace(/[\\/][^\\/]+$/, ""))}>
                        {selected.size === 1 ? "Ouvrir la conversation" : "Ouvrir le dossier Téléchargements"}
                    </button>
                )}

                <button className="edm-export-btn" onClick={doExport} disabled={selected.size === 0 || status === "fetching"}>
                    {status === "fetching" ? "Exporting..." : "Export"}
                </button>
            </ModalContent>
        </ModalRoot>
    );
}

function ExportButton() {
    return (
        <HeaderBarButton
            icon={ExportIcon}
            tooltip="Export DMs"
            onClick={() => openModal(props => <ExportDMModal rootProps={props} />)}
        />
    );
}

export default definePlugin({
    name: "ExportDM",
    enabledByDefault: true,
    description: "Exports your DMs with messages, images, videos, audio, links, embeds, stickers, reactions in TXT/JSON/CSV/MD/HTML.",
    authors: [{ name: "Nightcord", id: 0n }],
    dependencies: ["HeaderBarAPI"],

    start() { addHeaderBarButton("nightcord-export-dm", () => <ExportButton />, 4); },
    stop() { removeHeaderBarButton("nightcord-export-dm"); },
});
