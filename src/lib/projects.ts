import { db, saveProjectSnapshot } from "./db";
import { uid } from "./id";
import { useDoc } from "@/store/useDoc";
import { useUI } from "@/store/useUI";
import type { ProjectRecord } from "./types";
import { makeArtboard, normalizeArtboard } from "./artboard";

const LAST_KEY = "purecanvas-last-project";

/* localStorage can throw in privacy modes or when storage is blocked; guard
 * every access so a broken storage area degrades to "no last project" instead
 * of rejecting app bootstrap or breaking project removal. */
function safeGetLast(): string | null {
    try {
        return localStorage.getItem(LAST_KEY);
    } catch {
        return null;
    }
}

function safeSetLast(id: string): void {
    try {
        localStorage.setItem(LAST_KEY, id);
    } catch {
        /* ignore: the last-project pointer just won't persist */
    }
}

function safeClearLast(): void {
    try {
        localStorage.removeItem(LAST_KEY);
    } catch {
        /* ignore */
    }
}

export function makeProject(name = "Untitled"): ProjectRecord {
    const now = Date.now();
    return {
        id: uid("proj"),
        name,
        elements: [],
        camera: { x: 0, y: 0, zoom: 1 },
        artboard: makeArtboard(),
        createdAt: now,
        updatedAt: now,
    };
}

export async function openProject(
    id: string,
): Promise<ProjectRecord | undefined> {
    // Switching projects cancels the pending autosave debounce, so flush the
    // current document first or the last few edits are lost.
    const current = useDoc.getState();
    if (current.projectId && current.projectId !== id) {
        await saveProjectSnapshot(current.projectId, {
            name: current.projectName,
            elements: current.elements,
            camera: current.camera,
            artboard: current.artboard,
        }).catch(() => {
            /* keep switching even if the flush fails */
        });
    }
    const record = await db.projects.get(id);
    if (!record) return undefined;
    safeSetLast(id);
    useUI.getState().clearSelection();
    useUI.getState().setEditingText(null);
    useUI.getState().setTool("select");
    useDoc.getState().setProject({
        projectId: record.id,
        projectName: record.name,
        elements: record.elements,
        camera: record.camera,
        artboard: normalizeArtboard(record.artboard),
    });
    return record;
}

export async function createAndOpenProject(
    name = "Untitled",
): Promise<ProjectRecord> {
    const record = makeProject(name);
    await db.projects.put(record);
    await openProject(record.id);
    return record;
}

export async function renameProject(id: string, name: string): Promise<void> {
    await db.projects.update(id, { name, updatedAt: Date.now() });
    if (useDoc.getState().projectId === id)
        useDoc.getState().setProjectName(name);
}

export async function removeProject(id: string): Promise<void> {
    await db.transaction("rw", db.projects, db.assets, async () => {
        await db.projects.delete(id);
        await db.assets.where("projectId").equals(id).delete();
    });
    if (safeGetLast() === id) safeClearLast();
    if (useDoc.getState().projectId === id) {
        const next = await db.projects.orderBy("updatedAt").reverse().first();
        if (next) await openProject(next.id);
        else await createAndOpenProject();
    }
}

export async function bootstrapProject(): Promise<void> {
    const lastId = safeGetLast();
    if (lastId) {
        const opened = await openProject(lastId);
        if (opened) return;
    }
    const existing = await db.projects.orderBy("updatedAt").reverse().first();
    if (existing) {
        await openProject(existing.id);
        return;
    }
    await createAndOpenProject();
}
