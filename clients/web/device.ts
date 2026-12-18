import type { DeviceInfo } from '@suite/workspace';

// First match wins, so Edge and Opera come before Chrome, and Chrome before Safari.
const BROWSERS: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Windows/, 'Windows'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];
const find = (ua: string, table: [RegExp, string][]) => table.find(([re]) => re.test(ua))?.[1];

// A browser cannot read the hardware model, so it names itself by browser and OS.
export function browserDevice(ua = navigator.userAgent): DeviceInfo {
  const os = find(ua, SYSTEMS);
  return { brand: find(ua, BROWSERS) ?? 'Browser', model: os ? `on ${os}` : '', kind: 'browser' };
}
