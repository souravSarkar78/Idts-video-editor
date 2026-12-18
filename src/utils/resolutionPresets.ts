import { ResolutionPreset, ScalingMode } from '../types/ipc';

export interface ResolutionPresetOption {
  id: string;
  preset: ResolutionPreset;
  label: string;
  shortLabel: string;
  width: number;
  height: number;
}

export const RESOLUTION_PRESET_OPTIONS: ResolutionPresetOption[] = [
  {
    id: 'landscape_1080p',
    preset: 'landscape_16_9',
    label: 'Landscape (16:9) — 1920×1080 (HD)',
    shortLabel: '16:9 HD',
    width: 1920,
    height: 1080,
  },
  {
    id: 'landscape_4k',
    preset: 'landscape_16_9',
    label: 'Landscape (16:9) — 3840×2160 (4K UHD)',
    shortLabel: '16:9 4K',
    width: 3840,
    height: 2160,
  },
  {
    id: 'vertical_1080p',
    preset: 'vertical_9_16',
    label: 'Mobile Vertical (9:16) — 1080×1920 (Reels / Shorts / TikTok)',
    shortLabel: '9:16 HD',
    width: 1080,
    height: 1920,
  },
  {
    id: 'vertical_4k',
    preset: 'vertical_9_16',
    label: 'Mobile Vertical (9:16) — 2160×3840 (4K Vertical)',
    shortLabel: '9:16 4K',
    width: 2160,
    height: 3840,
  },
  {
    id: 'portrait_4_5',
    preset: 'portrait_4_5',
    label: 'Social Portrait (4:5) — 1080×1350 (Instagram Feed)',
    shortLabel: '4:5 Portrait',
    width: 1080,
    height: 1350,
  },
  {
    id: 'square_1_1',
    preset: 'square_1_1',
    label: 'Square (1:1) — 1080×1080',
    shortLabel: '1:1 Square',
    width: 1080,
    height: 1080,
  },
  {
    id: 'ultrawide_21_9',
    preset: 'ultrawide_21_9',
    label: 'Ultrawide (21:9) — 2560×1080',
    shortLabel: '21:9 Wide',
    width: 2560,
    height: 1080,
  },
];

export const SCALING_MODE_OPTIONS: Array<{ value: ScalingMode; label: string; description: string }> = [
  {
    value: 'fit_letterbox',
    label: 'Fit with Black Bars',
    description: 'Preserves full frame with letterboxing/pillarboxing when clip aspect differs.',
  },
  {
    value: 'fill_crop',
    label: 'Fill / Crop to Canvas',
    description: 'Scales up and center-crops overflowing edges to fill the entire canvas.',
  },
  {
    value: 'stretch',
    label: 'Stretch to Fill',
    description: 'Stretches mismatched frames non-proportionally to fit exact width × height.',
  },
];

/**
 * Clamps dimension to [min, 8192] and rounds odd integers up to the next even integer
 * for H.264 / H.265 / NVENC YUV420p compatibility.
 */
export function normalizeEvenDimension(value: number, min = 256): number {
  const safe = Number.isFinite(value) ? Math.round(value) : min;
  const clamped = Math.max(min, Math.min(8192, safe));
  return clamped % 2 === 0 ? clamped : Math.min(8192, clamped + 1);
}

/**
 * Maps dimensions to a canonical ResolutionPreset if exact match, else 'custom'.
 */
export function inferResolutionPreset(width: number, height: number): ResolutionPreset {
  const match = RESOLUTION_PRESET_OPTIONS.find((opt) => opt.width === width && opt.height === height);
  return match ? match.preset : 'custom';
}

export function findPresetOptionId(width: number, height: number, explicitPreset?: ResolutionPreset): string {
  if (explicitPreset === 'custom') return 'custom';
  const match = RESOLUTION_PRESET_OPTIONS.find((opt) => opt.width === width && opt.height === height);
  return match ? match.id : 'custom';
}

export function formatAspectRatioLabel(width: number, height: number): string {
  if (!width || !height) return '16:9';
  const ratio = width / height;
  if (Math.abs(ratio - 16 / 9) < 0.02) return '16:9';
  if (Math.abs(ratio - 9 / 16) < 0.02) return '9:16';
  if (Math.abs(ratio - 4 / 5) < 0.02) return '4:5';
  if (Math.abs(ratio - 1) < 0.02) return '1:1';
  if (Math.abs(ratio - 21 / 9) < 0.05) return '21:9';
  if (Math.abs(ratio - 4 / 3) < 0.02) return '4:3';
  return `${ratio.toFixed(2)}:1`;
}

/**
 * Returns true if the video clip orientation opposes the project canvas orientation
 * (e.g., vertical clip imported into a landscape project, or landscape clip into vertical).
 */
export function hasOrientationMismatch(
  clipW: number | undefined,
  clipH: number | undefined,
  projW: number,
  projH: number
): boolean {
  if (!clipW || !clipH || clipW <= 0 || clipH <= 0 || projW <= 0 || projH <= 0) {
    return false;
  }
  const clipIsVertical = clipH > clipW;
  const clipIsLandscape = clipW > clipH;
  const projIsVertical = projH > projW;
  const projIsLandscape = projW > projH;
  return (clipIsVertical && !projIsVertical) || (clipIsLandscape && projIsVertical) || (clipIsVertical !== projIsVertical && clipIsLandscape !== projIsLandscape);
}
