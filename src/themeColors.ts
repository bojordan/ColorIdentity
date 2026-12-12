import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { hslToHex } from './colorGenerator';

/**
 * Reads the active theme's real workbench colors so "subtle" intensity can
 * tint the surfaces the theme already has, instead of replacing them.
 *
 * VS Code has no API for reading resolved theme colors, so we locate the
 * theme's JSON file through the extension that contributes it.
 */

export interface ThemeColors {
    /** Workbench color id → #rrggbb, as far as we could resolve them. */
    colors: Record<string, string>;
    /** Human-readable description of where the colors came from (for logs). */
    source: string;
}

interface ThemeContribution {
    id?: string;
    label?: string;
    uiTheme?: string;
    path?: string;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/**
 * Strip `//` and block comments and trailing commas from JSONC text so it can
 * go through JSON.parse. String contents are left untouched.
 */
export function stripJsonComments(text: string): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        const next = text[i + 1];
        if (ch === '"') {
            const start = i;
            i++;
            while (i < text.length && text[i] !== '"') {
                i += text[i] === '\\' ? 2 : 1;
            }
            i++;
            out += text.slice(start, i);
        } else if (ch === '/' && next === '/') {
            while (i < text.length && text[i] !== '\n') {
                i++;
            }
        } else if (ch === '/' && next === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end < 0 ? text.length : end + 2;
        } else {
            out += ch;
            i++;
        }
    }
    // Trailing commas: a comma followed only by whitespace before } or ].
    // Safe after comment removal because a string can't start with } or ].
    return out.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * Parse #rgb, #rgba, #rrggbb or #rrggbbaa. Alpha is dropped — the surfaces we
 * tint are opaque in practice.
 */
export function parseHexColor(hex: string): { r: number; g: number; b: number } | undefined {
    const m = /^#([0-9a-f]{3,8})$/i.exec(hex.trim());
    if (!m) {
        return undefined;
    }
    let h = m[1];
    if (h.length === 3 || h.length === 4) {
        h = h.split('').map((c) => c + c).join('');
    }
    if (h.length !== 6 && h.length !== 8) {
        return undefined;
    }
    return {
        r: parseInt(h.substring(0, 2), 16),
        g: parseInt(h.substring(2, 4), 16),
        b: parseInt(h.substring(4, 6), 16),
    };
}

/** Normalize any accepted hex form to #rrggbb, or undefined if unparseable. */
function normalizeHex(hex: unknown): string | undefined {
    if (typeof hex !== 'string') {
        return undefined;
    }
    const rgb = parseHexColor(hex);
    return rgb ? rgbToHex(rgb.r, rgb.g, rgb.b) : undefined;
}

function rgbToHex(r: number, g: number, b: number): string {
    const c = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
    return `#${c(r)}${c(g)}${c(b)}`;
}

/**
 * Blend `amount`% of the identity hue into a base color.
 *
 * The hue is mixed in at a lightness close to the base's own (held within a
 * range where the hue is still visible), so a dark surface stays dark and a
 * light one stays light — only its cast changes.
 */
export function tintColor(baseHex: string, hue: number, amount: number): string {
    const base = parseHexColor(baseHex);
    if (!base) {
        return baseHex;
    }
    const baseLightness = (Math.max(base.r, base.g, base.b) + Math.min(base.r, base.g, base.b)) / 2 / 255 * 100;
    const tintLightness = Math.max(35, Math.min(65, baseLightness));
    const tint = parseHexColor(hslToHex(hue, 65, tintLightness))!;
    const t = Math.max(0, Math.min(100, amount)) / 100;
    return rgbToHex(
        base.r + (tint.r - base.r) * t,
        base.g + (tint.g - base.g) * t,
        base.b + (tint.b - base.b) * t
    );
}

/**
 * VS Code's built-in default for a surface when the theme doesn't define it.
 * Mirrors the workbench color registry for the keys we tint.
 */
export function defaultSurfaceColor(key: string, kind: vscode.ColorThemeKind): string | undefined {
    const light = kind === vscode.ColorThemeKind.Light;
    const hcLight = kind === vscode.ColorThemeKind.HighContrastLight;
    const hcDark = kind === vscode.ColorThemeKind.HighContrast;
    if (hcDark) {
        return '#000000';
    }
    if (hcLight) {
        return '#ffffff';
    }
    switch (key) {
        case 'titleBar.activeBackground': return light ? '#dddddd' : '#3c3c3c';
        case 'activityBar.background': return light ? '#2c2c2c' : '#333333';
        case 'statusBar.background': return '#007acc';
        case 'editorGroupHeader.tabsBackground': return light ? '#f3f3f3' : '#252526';
        default: return undefined;
    }
}

// ── Theme lookup ────────────────────────────────────────────────────────────

function uiThemeMatchesKind(uiTheme: string | undefined, kind: vscode.ColorThemeKind): boolean {
    switch (kind) {
        case vscode.ColorThemeKind.Light: return uiTheme === 'vs';
        case vscode.ColorThemeKind.HighContrast: return uiTheme === 'hc-black';
        case vscode.ColorThemeKind.HighContrastLight: return uiTheme === 'hc-light';
        case vscode.ColorThemeKind.Dark:
        default: return uiTheme === 'vs-dark';
    }
}

/** Theme setting ids that could name the active theme, most likely first. */
function candidateThemeIds(kind: vscode.ColorThemeKind): string[] {
    const workbench = vscode.workspace.getConfiguration('workbench');
    const autoDetect = vscode.workspace.getConfiguration('window').get<boolean>('autoDetectColorScheme', false);

    let preferredKey: string;
    switch (kind) {
        case vscode.ColorThemeKind.Light: preferredKey = 'preferredLightColorTheme'; break;
        case vscode.ColorThemeKind.HighContrast: preferredKey = 'preferredHighContrastColorTheme'; break;
        case vscode.ColorThemeKind.HighContrastLight: preferredKey = 'preferredHighContrastLightColorTheme'; break;
        default: preferredKey = 'preferredDarkColorTheme';
    }
    const configured = workbench.get<string>('colorTheme');
    const preferred = workbench.get<string>(preferredKey);
    const ordered = autoDetect ? [preferred, configured] : [configured, preferred];
    return ordered.filter((id): id is string => !!id);
}

function findThemeFile(kind: vscode.ColorThemeKind): { id: string; file: string } | undefined {
    const candidates = candidateThemeIds(kind);
    let kindMismatch: { id: string; file: string } | undefined;

    for (const id of candidates) {
        for (const ext of vscode.extensions.all) {
            const themes: ThemeContribution[] = ext.packageJSON?.contributes?.themes ?? [];
            for (const theme of themes) {
                if ((theme.id ?? theme.label) !== id || !theme.path) {
                    continue;
                }
                const found = { id, file: path.join(ext.extensionPath, theme.path) };
                if (uiThemeMatchesKind(theme.uiTheme, kind)) {
                    return found;
                }
                kindMismatch = kindMismatch ?? found;
            }
        }
    }
    // A theme whose declared kind disagrees with the active kind is still a
    // better guess than registry defaults.
    return kindMismatch;
}

/** Load a theme file's `colors`, following `include` chains. */
function loadThemeFileColors(file: string, depth = 0): Record<string, string> {
    if (depth > 5 || !file.toLowerCase().endsWith('.json')) {
        return {};
    }
    const json = JSON.parse(stripJsonComments(fs.readFileSync(file, 'utf8')));
    const included = typeof json.include === 'string'
        ? loadThemeFileColors(path.join(path.dirname(file), json.include), depth + 1)
        : {};
    return { ...included, ...(json.colors ?? {}) };
}

const cache = new Map<string, Record<string, string>>();

/**
 * Resolve the active theme's workbench colors. Never throws: if the theme
 * file can't be found or read, `colors` is empty and `source` says why, and
 * callers fall back to {@link defaultSurfaceColor}.
 */
export function readActiveThemeColors(kind: vscode.ColorThemeKind): ThemeColors {
    const theme = findThemeFile(kind);
    let colors: Record<string, string> = {};
    let source: string;

    if (!theme) {
        source = 'theme file not found — using VS Code default colors';
    } else {
        try {
            let raw = cache.get(theme.file);
            if (!raw) {
                raw = loadThemeFileColors(theme.file);
                cache.set(theme.file, raw);
            }
            for (const [key, value] of Object.entries(raw)) {
                const hex = normalizeHex(value);
                if (hex) {
                    colors[key] = hex;
                }
            }
            source = `theme "${theme.id}"`;
        } catch (err) {
            colors = {};
            source = `could not read theme "${theme.id}" (${err instanceof Error ? err.message : err}) — using VS Code default colors`;
        }
    }

    // The user's own user-level customizations sit on top of the theme. Only
    // the user-level value is read: the workspace-level one holds our output.
    const user = vscode.workspace.getConfiguration('workbench')
        .inspect<Record<string, unknown>>('colorCustomizations')?.globalValue ?? {};
    const scoped = theme ? user[`[${theme.id}]`] : undefined;
    const layers = [user, typeof scoped === 'object' && scoped !== null ? scoped as Record<string, unknown> : {}];
    let userKeys = 0;
    for (const layer of layers) {
        for (const [key, value] of Object.entries(layer)) {
            const hex = normalizeHex(value);
            if (hex) {
                colors[key] = hex;
                userKeys++;
            }
        }
    }
    if (userKeys > 0) {
        source += ` + ${userKeys} user color customization${userKeys === 1 ? '' : 's'}`;
    }

    return { colors, source };
}
