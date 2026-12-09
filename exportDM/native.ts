/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { app, IpcMainInvokeEvent, shell } from "electron";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const safe = (s: string) => s.replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").replace(/[. ]+$/, "").trim().slice(0, 60) || "DM";

/** Channel id written at the start of data.js ("window.DATA={"ch":"…"), null for exports made before it existed. */
async function exportChannel(dir: string): Promise<string | null | undefined> {
    const file = path.join(dir, "data.js");
    if (!existsSync(file)) return undefined; // free folder (or interrupted before data.js)
    const head = (await readFile(file, "utf-8")).slice(0, 200);
    return /"ch":"(\d+)"/.exec(head)?.[1] ?? null;
}

/**
 * Returns Downloads\DM_<name> (created with its media folder if needed). An existing export of the
 * same conversation, finished or interrupted, is reused: the media already there are not downloaded
 * again and the renderer merges the old data.js into the new one (see readExportData).
 * Two conversations can have the same name (same person on two accounts, groups with the same name):
 * a folder holding another channel's export is skipped for DM_<name> (2), (3)…
 * Old exports without a channel id may be either: the renderer compares their messages and passes the
 * folders it found to be another conversation in `exclude`.
 */
export async function createExportDir(_e: IpcMainInvokeEvent, name: string, channelId: string, exclude: string[] = []): Promise<string> {
    const base = path.join(app.getPath("downloads"), "DM_" + safe(name));
    for (let n = 1; ; n++) {
        const dir = n === 1 ? base : `${base} (${n})`;
        if (exclude.includes(dir)) continue;
        const ch = await exportChannel(dir);
        if (ch === undefined || ch === channelId || ch === null) {
            await mkdir(path.join(dir, "media"), { recursive: true });
            return dir;
        }
    }
}

/** Copies media files (relative paths) from one export folder to another. */
export async function copyFiles(_e: IpcMainInvokeEvent, from: string, to: string, rels: string[]): Promise<void> {
    await mkdir(path.join(to, "media"), { recursive: true });
    for (const rel of rels) {
        const src = path.join(from, rel);
        if (existsSync(src) && !existsSync(path.join(to, rel))) await copyFile(src, path.join(to, rel));
    }
}

/** The data.js of a previous export in this folder, or null. */
export async function readExportData(_e: IpcMainInvokeEvent, dir: string): Promise<string | null> {
    const file = path.join(dir, "data.js");
    return existsSync(file) ? readFile(file, "utf-8") : null;
}

export async function writeTextFile(_e: IpcMainInvokeEvent, dir: string, rel: string, content: string): Promise<void> {
    await writeFile(path.join(dir, rel), content, "utf-8");
}

async function downloadOne(dir: string, url: string, rel: string): Promise<boolean> {
    const dest = path.join(dir, rel);
    if (existsSync(dest)) return true; // already saved by an interrupted export of the same conversation
    const part = dest + ".part";
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const res = await fetch(url);
            if (res.status === 429 || res.status >= 500) {
                await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
                continue;
            }
            if (!res.ok || !res.body) return false;
            // streamed to disk (big videos never sit whole in memory), under .part until complete
            await pipeline(Readable.fromWeb(res.body as any), createWriteStream(part));
            await rename(part, dest);
            return true;
        } catch {
            await rm(part, { force: true }).catch(() => { });
            await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
        }
    }
    return false;
}

// One continuous download queue per export: the renderer keeps adding media while messages are still
// being fetched, so media and messages download at the same time and no slot waits on a slow file.
interface Job { dir: string; queue: { url: string; file: string; }[]; active: number; done: number; total: number; failed: string[]; concurrency: number; idle: (() => void)[]; }
const jobs = new Map<string, Job>();

function pump(job: Job) {
    while (job.active < job.concurrency && job.queue.length) {
        const it = job.queue.shift()!;
        job.active++;
        downloadOne(job.dir, it.url, it.file).then(ok => {
            if (!ok) job.failed.push(it.file);
            job.done++;
            job.active--;
            pump(job);
            if (!job.active && !job.queue.length) job.idle.splice(0).forEach(r => r());
        });
    }
}

export function enqueueDownloads(_e: IpcMainInvokeEvent, jobId: string, dir: string, items: { url: string; file: string; }[], concurrency = 16): void {
    let job = jobs.get(jobId);
    if (!job) jobs.set(jobId, job = { dir, queue: [], active: 0, done: 0, total: 0, failed: [], concurrency, idle: [] });
    job.queue.push(...items);
    job.total += items.length;
    pump(job);
}

export function downloadProgress(_e: IpcMainInvokeEvent, jobId: string): { done: number; total: number; } {
    const job = jobs.get(jobId);
    return { done: job?.done ?? 0, total: job?.total ?? 0 };
}

/** Waits for every queued download of the export; returns the relative paths that failed. */
export async function finishDownloads(_e: IpcMainInvokeEvent, jobId: string): Promise<string[]> {
    const job = jobs.get(jobId);
    if (!job) return [];
    if (job.active || job.queue.length) await new Promise<void>(r => job.idle.push(r));
    jobs.delete(jobId);
    return job.failed;
}

export async function openPath(_e: IpcMainInvokeEvent, p: string): Promise<void> {
    if (p) await shell.openPath(p);
}
