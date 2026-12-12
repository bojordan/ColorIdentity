import * as vscode from 'vscode';
import { hslToHex } from './colorGenerator';
import { generateColorSwatch } from './swatchGenerator';
import { ColorMode, Intensity, ThemeProfile } from './types';
import { extractThemeBaseHue, generateHarmonyGroups } from './themeAnalyzer';

export interface ColorPreset {
    label: string;
    hue: number;
    /** Shown in the short color list; the rest sit behind "More Colors…". */
    primary?: boolean;
}

export const COLOR_PRESETS: ColorPreset[] = [
    { label: 'Red',         hue: 0,   primary: true },
    { label: 'Orange',      hue: 30,  primary: true },
    { label: 'Yellow',      hue: 55  },
    { label: 'Lime',        hue: 80  },
    { label: 'Green',       hue: 120, primary: true },
    { label: 'Mint',        hue: 150 },
    { label: 'Teal',        hue: 175, primary: true },
    { label: 'Cyan',        hue: 190 },
    { label: 'Blue',        hue: 220, primary: true },
    { label: 'Indigo',      hue: 245 },
    { label: 'Purple',      hue: 270, primary: true },
    { label: 'Magenta',     hue: 300 },
    { label: 'Pink',        hue: 330, primary: true },
    { label: 'Rose',        hue: 350 },
];

// ── Main menu ───────────────────────────────────────────────────────────────

export type MenuAction =
    | { kind: 'chooseColor' }
    | { kind: 'intensity'; intensity: Intensity }
    | { kind: 'openSettings' };

export interface MenuState {
    enabled: boolean;
    intensity: Intensity;
    /** Short description of the current color, e.g. "hue 215° · harmony". */
    colorSummary: string;
}

const INTENSITY_ITEMS: { intensity: Intensity; label: string; description: string }[] = [
    { intensity: 'full',   label: 'Full',   description: 'Solid identity colors' },
    { intensity: 'subtle', label: 'Subtle', description: "A light tint over the theme's own colors" },
    { intensity: 'off',    label: 'Off',    description: "Stay active, but leave the theme's colors alone" },
];

/**
 * The top-level ColorIdentity menu: one entry to change the color, and the
 * three intensity levels. Returns undefined if dismissed.
 */
export async function showMainMenu(state: MenuState): Promise<MenuAction | undefined> {
    type MenuItem = vscode.QuickPickItem & { _action?: MenuAction };
    const items: MenuItem[] = [];

    if (!state.enabled) {
        items.push({
            label: '$(warning) ColorIdentity is disabled in settings',
            description: 'Open settings to enable it',
            _action: { kind: 'openSettings' },
        });
    }

    items.push({ label: 'Color', kind: vscode.QuickPickItemKind.Separator });
    items.push({
        label: '$(symbol-color) Change Color…',
        description: state.colorSummary,
        _action: { kind: 'chooseColor' },
    });

    items.push({ label: 'Intensity', kind: vscode.QuickPickItemKind.Separator });
    for (const item of INTENSITY_ITEMS) {
        const current = item.intensity === state.intensity;
        items.push({
            label: `${current ? '$(check)' : '$(blank)'} ${item.label}`,
            description: item.description,
            _action: { kind: 'intensity', intensity: item.intensity },
        });
    }

    const picked = await vscode.window.showQuickPick(items, {
        title: 'ColorIdentity',
        placeHolder: 'Change how this workspace is colored',
        matchOnDescription: true,
    });
    return picked?._action;
}

// ── Color picker ────────────────────────────────────────────────────────────

/** Result from the color picker. */
export interface ColorPickResult {
    /** Absolute hue to set (or null to reset to automatic). */
    hue: number | null;
    /**
     * If set, this is the signed offset from the theme's base hue.
     * The extension should persist this so the color adapts on theme change.
     * Only meaningful when a theme base hue was detected.
     */
    harmonyOffset?: number;
}

type PickItem = vscode.QuickPickItem & {
    _hue?: number | null;
    _offset?: number;
    _action?: 'info' | 'custom' | 'more';
};

/**
 * Show a quick pick of colors with accurate theme-aware swatches. The first
 * view is a short list; "More Colors…" opens the full list plus custom hue
 * entry. Returns the chosen hue (null = automatic), or undefined if the user
 * dismissed the picker.
 */
export async function showColorPicker(
    currentHue: number,
    themeProfile: ThemeProfile,
    swatchDir: string,
    colorMode: ColorMode = 'simple'
): Promise<ColorPickResult | undefined> {
    const build = colorMode === 'harmonized' ? harmonizedItems : simpleItems;

    let picked = await pick(build(currentHue, themeProfile, swatchDir, false));
    if (picked?._action === 'more') {
        picked = await pick(build(currentHue, themeProfile, swatchDir, true));
    }
    if (!picked || picked._action === 'info') {
        return undefined;
    }

    if (picked._action === 'custom') {
        const input = await vscode.window.showInputBox({
            title: 'ColorIdentity: Custom Hue',
            prompt: 'Enter a hue value (0 = red, 120 = green, 240 = blue)',
            value: String(currentHue),
            validateInput: (value) => {
                const n = Number(value);
                if (isNaN(n) || n < 0 || n > 360) {
                    return 'Please enter a number between 0 and 360';
                }
                return undefined;
            },
        });
        if (input === undefined) {
            return undefined;
        }
        return { hue: Number(input) };
    }

    return {
        hue: picked._hue ?? null,
        harmonyOffset: picked._offset,
    };
}

function pick(items: PickItem[]): Thenable<PickItem | undefined> {
    return vscode.window.showQuickPick(items, {
        title: 'ColorIdentity: Choose a Color',
        placeHolder: 'Pick a color for this workspace',
        matchOnDescription: true,
    });
}

const AUTOMATIC_ITEM: PickItem = {
    label: '$(refresh) Automatic',
    description: 'Derive hue from workspace name',
    _hue: null,
};

const SEPARATOR: PickItem = { label: '', kind: vscode.QuickPickItemKind.Separator };

/** Rows that close a list: "More Colors…" in the short view, custom hue in the full one. */
function trailingItems(showAll: boolean): PickItem[] {
    return [
        SEPARATOR,
        showAll
            ? { label: '$(edit) Custom Hue…', description: 'Enter a value from 0 to 360', _action: 'custom' }
            : { label: '$(ellipsis) More Colors…', description: 'Full list and custom hue', _action: 'more' },
    ];
}

function colorItem(
    label: string,
    hue: number,
    extraDescription: string | undefined,
    currentHue: number,
    themeProfile: ThemeProfile,
    swatchDir: string,
    offset?: number
): PickItem {
    const previewHex = hslToHex(hue, themeProfile.baseSaturation, themeProfile.baseLightness);
    return {
        label,
        description: [`hue ${hue}°`, previewHex, extraDescription].filter(Boolean).join('  ·  '),
        detail: currentHue === hue ? '$(check) Currently selected' : undefined,
        iconPath: generateColorSwatch(swatchDir, previewHex),
        _hue: hue,
        _offset: offset,
    };
}

// ── Simple Mode ─────────────────────────────────────────────────────────────

function simpleItems(
    currentHue: number,
    themeProfile: ThemeProfile,
    swatchDir: string,
    showAll: boolean
): PickItem[] {
    const items: PickItem[] = [AUTOMATIC_ITEM, SEPARATOR];
    for (const preset of COLOR_PRESETS) {
        if (showAll || preset.primary) {
            items.push(colorItem(preset.label, preset.hue, undefined, currentHue, themeProfile, swatchDir));
        }
    }
    return items.concat(trailingItems(showAll));
}

// ── Harmonized Mode ─────────────────────────────────────────────────────────

function harmonizedItems(
    currentHue: number,
    themeProfile: ThemeProfile,
    swatchDir: string,
    showAll: boolean
): PickItem[] {
    const themeBaseHue = extractThemeBaseHue();
    const groups = generateHarmonyGroups(themeBaseHue, themeProfile);

    const items: PickItem[] = [AUTOMATIC_ITEM, SEPARATOR];

    if (showAll) {
        items.push({
            label: `$(info) Theme base hue: ${themeBaseHue}°`,
            description: 'Colors will adapt when you change themes',
            _action: 'info',
        });
    }

    for (const group of groups) {
        if (showAll) {
            items.push({ label: group.label, kind: vscode.QuickPickItemKind.Separator });
        }
        for (const suggestion of group.hues) {
            if (showAll || suggestion.primary) {
                items.push(colorItem(
                    suggestion.label,
                    suggestion.hue,
                    suggestion.reason,
                    currentHue,
                    themeProfile,
                    swatchDir,
                    suggestion.offset
                ));
            }
        }
    }

    return items.concat(trailingItems(showAll));
}
