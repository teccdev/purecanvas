import { create } from "zustand";
import type { GradientFill, PenVariant, Shadow, ShapeKind, Tool } from "@/lib/types";

export type Theme = "dark" | "light";
export type ExportBackground = "transparent" | "theme" | "white" | "black";
export type ExportPadding = "normal" | "small" | "none";
export type ExportScope = "all" | "artboard" | "selection";
export type ExportFormat = "png" | "webp" | "jpeg" | "svg" | "pdf";
/** `all` exports every slide; a number picks one slide by index. */
export type ExportSlide = "all" | number;

/**
 * Treat a viewport as mobile when it is narrow (≤ 768px) or driven by a coarse
 * pointer (touch), so landscape phones and touch tablets get the mobile UI too.
 * A comma-separated media query list is an implicit OR.
 */
export const MOBILE_MEDIA_QUERY = "(max-width: 768px), (pointer: coarse)";

/** Monotonic nonce so two zoom requests can never collide (Date.now() can). */
let zoomNonceCounter = 0;

interface Defaults {
    color: string;
    fill: string;
    /** Gradient applied to new shapes; null means solid fill. */
    gradient: GradientFill | null;
    /** Drop shadow applied to new elements (all but Pen strokes); null means none. */
    shadow: Shadow | null;
    strokeWidth: number;
    filled: boolean;
    cornerRadius: number;
    shapeKind: ShapeKind;
    penWidth: number;
    highlighterWidth: number;
    fontFamily: string;
    fontSize: number;
    fontWeight: number;
    textAlign: "left" | "center" | "right";
    arrowStart: boolean;
    arrowEnd: boolean;
    lineRounded: boolean;
    iconLib: "lucide" | "material";
    iconName: string;
    iconStrokeWidth: number;
    iconFilled: boolean;
    iconFill: string;
    iconRounded: boolean;
    textStroke: string;
    textStrokeWidth: number;
    imageStroke: string;
    imageStrokeWidth: number;
}

interface UIState {
    theme: Theme;
    tool: Tool;
    penVariant: PenVariant;
    selectedIds: string[];
    editingTextId: string | null;
    /** Mobile stand-in for Shift: lock aspect while resizing or drawing a shape. */
    uniformScale: boolean;
    /** Image being cropped. Handles change the window; dragging pans the photo. */
    croppingId: string | null;
    defaults: Defaults;
    layersOpen: boolean;
    exportBackground: ExportBackground;
    exportPadding: ExportPadding;
    exportScope: ExportScope;
    exportFormat: ExportFormat;
    exportSlide: ExportSlide;
    zoomRequest: { value: number; nonce: number } | null;
    isMobile: boolean;
    propertiesOpen: boolean;
    presenting: boolean;
    presentIndex: number;
    /** Show the dot grid and snap to it. */
    gridEnabled: boolean;
    /**
     * Set once the user toggles the grid manually. After that, entering or
     * leaving Canvas mode no longer changes the grid automatically.
     */
    gridUserOverride: boolean;

    setTheme: (t: Theme) => void;
    toggleTheme: () => void;
    setTool: (t: Tool) => void;
    setPenVariant: (v: PenVariant) => void;
    setSelection: (ids: string[]) => void;
    addToSelection: (ids: string[]) => void;
    toggleSelection: (id: string) => void;
    clearSelection: () => void;
    setEditingText: (id: string | null) => void;
    setUniformScale: (on: boolean) => void;
    setCropping: (id: string | null) => void;
    setDefaults: (patch: Partial<Defaults>) => void;
    setLayersOpen: (open: boolean) => void;
    setExportBackground: (b: ExportBackground) => void;
    setExportPadding: (p: ExportPadding) => void;
    setExportScope: (scope: ExportScope) => void;
    setExportFormat: (format: ExportFormat) => void;
    setExportSlide: (slide: ExportSlide) => void;
    requestZoom: (value: number) => void;
    setIsMobile: (v: boolean) => void;
    setPropertiesOpen: (open: boolean) => void;
    toggleProperties: () => void;
    startPresenting: (index?: number) => void;
    stopPresenting: () => void;
    setPresentIndex: (index: number) => void;
    setGridEnabled: (enabled: boolean) => void;
    /** Follow Canvas mode unless the user has taken manual control of the grid. */
    syncGridToArtboard: (artboardEnabled: boolean) => void;
}

const initialDefaults: Defaults = {
    color: "#e5e7eb",
    fill: "#818cf8",
    gradient: null,
    shadow: null,
    strokeWidth: 3,
    filled: true,
    cornerRadius: 8,
    shapeKind: "rect",
    penWidth: 4,
    highlighterWidth: 18,
    fontFamily: "Inter",
    fontSize: 32,
    fontWeight: 600,
    textAlign: "left",
    arrowStart: false,
    arrowEnd: false,
    lineRounded: true,
    iconLib: "lucide",
    iconName: "Star",
    iconStrokeWidth: 2,
    iconFilled: false,
    iconFill: "#818cf8",
    iconRounded: false,
    textStroke: "#111827",
    textStrokeWidth: 0,
    imageStroke: "#111827",
    imageStrokeWidth: 0,
};

function readStoredTheme(): Theme | null {
    try {
        const saved = localStorage.getItem("purecanvas-theme");
        return saved === "light" || saved === "dark" ? saved : null;
    } catch {
        return null;
    }
}

function storeTheme(theme: Theme): void {
    try {
        localStorage.setItem("purecanvas-theme", theme);
    } catch {
        /* storage unavailable (private mode / blocked) */
    }
}

function getInitialTheme(): Theme {
    return readStoredTheme() ?? "dark";
}

function getInitialIsMobile(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return false;
    }
    try {
        return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
    } catch {
        return false;
    }
}

const EXPORT_BACKGROUNDS: ExportBackground[] = [
    "transparent",
    "theme",
    "white",
    "black",
];
const EXPORT_PADDING_VALUES: ExportPadding[] = ["normal", "small", "none"];
const EXPORT_SCOPES: ExportScope[] = ["all", "artboard", "selection"];
const EXPORT_FORMATS: ExportFormat[] = ["png", "webp", "jpeg", "svg", "pdf"];

interface StoredExport {
    background?: ExportBackground;
    padding?: ExportPadding;
    scope?: ExportScope;
    format?: ExportFormat;
    slide?: ExportSlide;
}

function readStoredExport(): StoredExport {
    try {
        const raw = localStorage.getItem("purecanvas-export");
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Partial<StoredExport>;
        return {
            background: EXPORT_BACKGROUNDS.includes(
                parsed.background as ExportBackground
            )
                ? (parsed.background as ExportBackground)
                : undefined,
            padding: EXPORT_PADDING_VALUES.includes(parsed.padding as ExportPadding)
                ? (parsed.padding as ExportPadding)
                : undefined,
            scope: EXPORT_SCOPES.includes(parsed.scope as ExportScope)
                ? (parsed.scope as ExportScope)
                : undefined,
            format: EXPORT_FORMATS.includes(parsed.format as ExportFormat)
                ? (parsed.format as ExportFormat)
                : undefined,
            slide:
                parsed.slide === "all" ||
                (typeof parsed.slide === "number" &&
                    Number.isInteger(parsed.slide) &&
                    parsed.slide >= 0)
                    ? parsed.slide
                    : undefined,
        };
    } catch {
        return {};
    }
}

function storeExport(next: StoredExport): void {
    try {
        localStorage.setItem("purecanvas-export", JSON.stringify(next));
    } catch {
        /* storage unavailable (private mode / blocked) */
    }
}

const initialExport = readStoredExport();

export const useUI = create<UIState>((set, get) => ({
    theme: getInitialTheme(),
    tool: "select",
    penVariant: "pen",
    selectedIds: [],
    editingTextId: null,
    uniformScale: false,
    croppingId: null,
    defaults: initialDefaults,
    layersOpen: false,
    exportBackground: initialExport.background ?? "theme",
    exportPadding: initialExport.padding ?? "normal",
    exportScope: initialExport.scope ?? "all",
    exportFormat: initialExport.format ?? "png",
    exportSlide: initialExport.slide ?? "all",
    zoomRequest: null,
    isMobile: getInitialIsMobile(),
    propertiesOpen: false,
    presenting: false,
    presentIndex: 0,
    gridEnabled: true,
    gridUserOverride: false,

    setTheme: (t) => {
        storeTheme(t);
        set({ theme: t });
    },
    toggleTheme: () => {
        const next = get().theme === "dark" ? "light" : "dark";
        storeTheme(next);
        set({ theme: next });
    },
    setTool: (t) =>
        set((s) => ({
            tool: t,
            editingTextId: null,
            croppingId: t === "select" ? s.croppingId : null,
        })),

    setPenVariant: (v) => set({ penVariant: v, tool: "pen" }),
    setSelection: (ids) =>
        set((s) => ({
            selectedIds: ids,
            croppingId: s.croppingId && ids.includes(s.croppingId) ? s.croppingId : null,
        })),
    addToSelection: (ids) =>
        set((s) => ({
            selectedIds: Array.from(new Set([...s.selectedIds, ...ids])),
        })),
    toggleSelection: (id) =>
        set((s) => {
            const selectedIds = s.selectedIds.includes(id)
                ? s.selectedIds.filter((x) => x !== id)
                : [...s.selectedIds, id];
            return {
                selectedIds,
                croppingId:
                    s.croppingId && selectedIds.includes(s.croppingId) ? s.croppingId : null,
            };
        }),
    clearSelection: () => set({ selectedIds: [], croppingId: null }),
    setEditingText: (id) => set({ editingTextId: id, croppingId: null }),
    setUniformScale: (on) => set({ uniformScale: on }),
    setCropping: (id) =>
        set((s) => ({
            croppingId: id,
            tool: id ? "select" : s.tool,
            editingTextId: null,
            selectedIds: id && !s.selectedIds.includes(id) ? [id] : s.selectedIds,
        })),

    setDefaults: (patch) =>
        set((s) => ({ defaults: { ...s.defaults, ...patch } })),
    setLayersOpen: (open) => set({ layersOpen: open }),
    setExportBackground: (b) => {
        set({ exportBackground: b });
        storeExport({
            background: b,
            padding: get().exportPadding,
            scope: get().exportScope,
            format: get().exportFormat,
            slide: get().exportSlide,
        });
    },
    setExportPadding: (p) => {
        set({ exportPadding: p });
        storeExport({
            background: get().exportBackground,
            padding: p,
            scope: get().exportScope,
            format: get().exportFormat,
            slide: get().exportSlide,
        });
    },
    setExportScope: (scope) => {
        set({ exportScope: scope });
        storeExport({
            background: get().exportBackground,
            padding: get().exportPadding,
            scope,
            format: get().exportFormat,
            slide: get().exportSlide,
        });
    },
    setExportFormat: (format) => {
        set({ exportFormat: format });
        storeExport({
            background: get().exportBackground,
            padding: get().exportPadding,
            scope: get().exportScope,
            format,
            slide: get().exportSlide,
        });
    },
    setExportSlide: (slide) => {
        set({ exportSlide: slide });
        storeExport({
            background: get().exportBackground,
            padding: get().exportPadding,
            scope: get().exportScope,
            format: get().exportFormat,
            slide,
        });
    },
    requestZoom: (value) =>
        set({ zoomRequest: { value, nonce: ++zoomNonceCounter } }),
    setIsMobile: (v) =>
        set((s) => (s.isMobile === v ? s : { isMobile: v })),
    setPropertiesOpen: (open) => set({ propertiesOpen: open }),
    toggleProperties: () =>
        set((s) => ({ propertiesOpen: !s.propertiesOpen })),
    startPresenting: (index = 0) =>
        set({ presenting: true, presentIndex: Math.max(0, index) }),
    stopPresenting: () => set({ presenting: false }),
    setPresentIndex: (index) => set({ presentIndex: Math.max(0, index) }),
    setGridEnabled: (enabled) =>
        set({ gridEnabled: enabled, gridUserOverride: true }),
    syncGridToArtboard: (artboardEnabled) =>
        set((s) =>
            s.gridUserOverride
                ? s
                : { gridEnabled: !artboardEnabled }
        ),
}));
