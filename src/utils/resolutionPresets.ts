import { ResolutionPreset, ScalingMode } from '../types/ipc';

export type ResolutionPresetCategory =
  | 'landscape'
  | 'mobile_vertical'
  | 'social_portrait'
  | 'mobile_screen'
  | 'square';

export interface ResolutionPresetOption {
  id: string;
  preset: ResolutionPreset;
  category: ResolutionPresetCategory;
  label: string;
  shortLabel: string;
  width: number;
  height: number;
}

export const RESOLUTION_PRESET_GROUPS: Array<{
  category: ResolutionPresetCategory;
  label: string;
}> = [
  { category: 'landscape', label: 'Landscape & Cinema' },
  { category: 'mobile_vertical', label: 'Mobile Vertical (9:16)' },
  { category: 'social_portrait', label: 'Social & Mobile Portrait (4:5, 3:4, 2:3)' },
  { category: 'mobile_screen', label: 'Mobile Device Screens (9:19.5, 9:20)' },
  { category: 'square', label: 'Square (1:1)' },
];

export const RESOLUTION_PRESET_OPTIONS: ResolutionPresetOption[] = [
  // Landscape & Cinema
  {
    id: 'landscape_720p',
    preset: 'landscape_16_9',
    category: 'landscape',
    label: 'Landscape (16:9) — 1280×720 (HD)',
    shortLabel: '16:9 720p',
    width: 1280,
    height: 720,
  },
  {
    id: 'landscape_1080p',
    preset: 'landscape_16_9',
    category: 'landscape',
    label: 'Landscape (16:9) — 1920×1080 (Full HD)',
    shortLabel: '16:9 HD',
    width: 1920,
    height: 1080,
  },
  {
    id: 'landscape_2k',
    preset: 'landscape_16_9',
    category: 'landscape',
    label: 'Landscape (16:9) — 2560×1440 (2K QHD)',
    shortLabel: '16:9 2K',
    width: 2560,
    height: 1440,
  },
  {
    id: 'landscape_2_7k',
    preset: 'landscape_16_9',
    category: 'landscape',
    label: 'Landscape (16:9) — 2704×1520 (2.7K)',
    shortLabel: '16:9 2.7K',
    width: 2704,
    height: 1520,
  },
  {
    id: 'landscape_4k',
    preset: 'landscape_16_9',
    category: 'landscape',
    label: 'Landscape (16:9) — 3840×2160 (4K UHD)',
    shortLabel: '16:9 4K',
    width: 3840,
    height: 2160,
  },
  {
    id: 'ultrawide_21_9',
    preset: 'ultrawide_21_9',
    category: 'landscape',
    label: 'Ultrawide (21:9) — 2560×1080',
    shortLabel: '21:9 Wide',
    width: 2560,
    height: 1080,
  },

  // Mobile Vertical (9:16)
  {
    id: 'vertical_540p',
    preset: 'vertical_9_16',
    category: 'mobile_vertical',
    label: 'Mobile Vertical (9:16) — 540×960 (Data Saver / Draft)',
    shortLabel: '9:16 540p',
    width: 540,
    height: 960,
  },
  {
    id: 'vertical_720p',
    preset: 'vertical_9_16',
    category: 'mobile_vertical',
    label: 'Mobile Vertical (9:16) — 720×1280 (HD Vertical / Stories)',
    shortLabel: '9:16 720p',
    width: 720,
    height: 1280,
  },
  {
    id: 'vertical_1080p',
    preset: 'vertical_9_16',
    category: 'mobile_vertical',
    label: 'Mobile Vertical (9:16) — 1080×1920 (Reels / Shorts / TikTok)',
    shortLabel: '9:16 HD',
    width: 1080,
    height: 1920,
  },
  {
    id: 'vertical_1440p',
    preset: 'vertical_9_16',
    category: 'mobile_vertical',
    label: 'Mobile Vertical (9:16) — 1440×2560 (2K QHD Vertical)',
    shortLabel: '9:16 2K',
    width: 1440,
    height: 2560,
  },
  {
    id: 'vertical_4k',
    preset: 'vertical_9_16',
    category: 'mobile_vertical',
    label: 'Mobile Vertical (9:16) — 2160×3840 (4K Vertical)',
    shortLabel: '9:16 4K',
    width: 2160,
    height: 3840,
  },

  // Social & Mobile Portrait (4:5, 3:4, 2:3)
  {
    id: 'portrait_4_5_hd',
    preset: 'portrait_4_5',
    category: 'social_portrait',
    label: 'Social Portrait (4:5) — 864×1080 (Compact Feed)',
    shortLabel: '4:5 864p',
    width: 864,
    height: 1080,
  },
  {
    id: 'portrait_4_5',
    preset: 'portrait_4_5',
    category: 'social_portrait',
    label: 'Social Portrait (4:5) — 1080×1350 (Instagram Feed / Threads)',
    shortLabel: '4:5 Portrait',
    width: 1080,
    height: 1350,
  },
  {
    id: 'portrait_4_5_2k',
    preset: 'portrait_4_5',
    category: 'social_portrait',
    label: 'Social Portrait (4:5) — 1440×1800 (High-Res 4:5 Portrait)',
    shortLabel: '4:5 1440p',
    width: 1440,
    height: 1800,
  },
  {
    id: 'portrait_3_4_hd',
    preset: 'portrait_3_4',
    category: 'social_portrait',
    label: 'Mobile Portrait (3:4) — 720×960 (Compact 3:4)',
    shortLabel: '3:4 720p',
    width: 720,
    height: 960,
  },
  {
    id: 'portrait_3_4',
    preset: 'portrait_3_4',
    category: 'social_portrait',
    label: 'Mobile Portrait (3:4) — 1080×1440 (Instagram 3:4 / RedNote)',
    shortLabel: '3:4 Portrait',
    width: 1080,
    height: 1440,
  },
  {
    id: 'portrait_2_3_pin',
    preset: 'portrait_2_3',
    category: 'social_portrait',
    label: 'Mobile Portrait (2:3) — 1000×1500 (Pinterest Idea Pin)',
    shortLabel: '2:3 Pin',
    width: 1000,
    height: 1500,
  },
  {
    id: 'portrait_2_3',
    preset: 'portrait_2_3',
    category: 'social_portrait',
    label: 'Mobile Portrait (2:3) — 1080×1620 (Tall Portrait)',
    shortLabel: '2:3 1080p',
    width: 1080,
    height: 1620,
  },

  // Mobile Device Screens (9:19.5, 9:20)
  {
    id: 'mobile_iphone_fhd',
    preset: 'portrait_9_19_5',
    category: 'mobile_screen',
    label: 'Mobile Screen (9:19.5) — 1080×2340 (iPhone / FHD+ Tall)',
    shortLabel: '9:19.5 FHD+',
    width: 1080,
    height: 2340,
  },
  {
    id: 'mobile_iphone_pro',
    preset: 'portrait_9_19_5',
    category: 'mobile_screen',
    label: 'iPhone Pro Screen (9:19.5) — 1170×2532',
    shortLabel: 'iPhone Pro',
    width: 1170,
    height: 2532,
  },
  {
    id: 'mobile_iphone_max',
    preset: 'portrait_9_19_5',
    category: 'mobile_screen',
    label: 'iPhone Pro Max Screen (9:19.5) — 1290×2796',
    shortLabel: 'iPhone Max',
    width: 1290,
    height: 2796,
  },
  {
    id: 'mobile_android_20_9',
    preset: 'portrait_9_20',
    category: 'mobile_screen',
    label: 'Android Tall Screen (9:20) — 1080×2400 (20:9 FHD+)',
    shortLabel: '9:20 FHD+',
    width: 1080,
    height: 2400,
  },
  {
    id: 'mobile_android_qhd',
    preset: 'portrait_9_20',
    category: 'mobile_screen',
    label: 'Android QHD+ Screen (9:20) — 1440×3200',
    shortLabel: '9:20 QHD+',
    width: 1440,
    height: 3200,
  },

  // Square (1:1)
  {
    id: 'square_720',
    preset: 'square_1_1',
    category: 'square',
    label: 'Square (1:1) — 720×720 (Compact Social)',
    shortLabel: '1:1 720p',
    width: 720,
    height: 720,
  },
  {
    id: 'square_1_1',
    preset: 'square_1_1',
    category: 'square',
    label: 'Square (1:1) — 1080×1080 (Instagram / LinkedIn / X)',
    shortLabel: '1:1 Square',
    width: 1080,
    height: 1080,
  },
  {
    id: 'square_4k',
    preset: 'square_1_1',
    category: 'square',
    label: 'Square (1:1) — 2160×2160 (4K Square)',
    shortLabel: '1:1 4K',
    width: 2160,
    height: 2160,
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
  if (Math.abs(ratio - 3 / 4) < 0.02) return '3:4';
  if (Math.abs(ratio - 2 / 3) < 0.02) return '2:3';
  if (Math.abs(ratio - 9 / 19.5) < 0.006) return '9:19.5';
  if (Math.abs(ratio - 9 / 20) < 0.006) return '9:20';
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
