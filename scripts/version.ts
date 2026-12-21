// One version and build number for every client. The root package.json holds
// them (`version`, `buildNumber`); this script copies them into the Mac
// Info.plist, the Android Gradle file and the iPhone Xcode project.
//
//   npm run release:version              check every client matches (default)
//   npm run release:version -- 0.2.0     set the version and raise the build
//   npm run release:version -- --build   raise the build only
//   npm run release:version -- --sync    copy package.json's values everywhere
//
// The build number is one integer shared by all clients. It only goes up:
// each raise takes the highest build found anywhere plus one, so App Store,
// Play and Mac builds never reuse a number. Versions are three numbers
// (major.minor.patch) because the App Store accepts nothing else.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Release = { version: string; build: number };
export type Found = { version: string[]; build: string[] };
export type Target = {
  file: string;
  read(text: string): Found;
  write(text: string, release: Release): string;
};

/** Each pattern captures (before)(value)(after). Every match in the file is read and written. */
function patterns(file: string, version: RegExp[], build: RegExp[]): Target {
  const all = (text: string, list: RegExp[]) =>
    list.flatMap((re) => [...text.matchAll(re)].map((m) => m[2]));
  const put = (text: string, list: RegExp[], value: string) =>
    list.reduce((t, re) => t.replace(re, (_, a, _v, b) => a + value + b), text);
  return {
    file,
    read: (text) => ({ version: all(text, version), build: all(text, build) }),
    write: (text, r) => put(put(text, version, r.version), build, String(r.build)),
  };
}

/** A JSON file, rewritten the way npm writes it (two spaces and a final newline). */
function json(
  file: string,
  get: (data: any) => Partial<Found>,
  set: (data: any, r: Release) => void,
): Target {
  return {
    file,
    read: (text) => {
      const found = get(JSON.parse(text));
      return { version: found.version ?? [], build: found.build ?? [] };
    },
    write: (text, r) => {
      const data = JSON.parse(text);
      set(data, r);
      return JSON.stringify(data, null, 2) + '\n';
    },
  };
}

export const targets: Target[] = [
  json(
    'package.json',
    (d) => ({ version: [d.version], build: d.buildNumber == null ? [] : [String(d.buildNumber)] }),
    (d, r) => {
      d.version = r.version;
      d.buildNumber = r.build;
    },
  ),
  json(
    'package-lock.json',
    (d) => ({ version: [d.version, d.packages[''].version] }),
    (d, r) => {
      d.version = r.version;
      d.packages[''].version = r.version;
    },
  ),
  patterns(
    'clients/macos/Info.plist',
    [/(<key>CFBundleShortVersionString<\/key>\s*<string>)([^<]*)(<\/string>)/g],
    [/(<key>CFBundleVersion<\/key>\s*<string>)([^<]*)(<\/string>)/g],
  ),
  patterns(
    'clients/mobile/android/app/build.gradle',
    [/(\bversionName\s+")([^"]*)(")/g],
    [/(\bversionCode\s+)(\d+)()/g],
  ),
  patterns(
    'clients/mobile/ios/OfflineSuite.xcodeproj/project.pbxproj',
    [/(\bMARKETING_VERSION = )([^;]*)(;)/g],
    [/(\bCURRENT_PROJECT_VERSION = )([^;]*)(;)/g],
  ),
];

// Android's versionCode ceiling.
const MAX_BUILD = 2_100_000_000;

export function parseVersion(v: string): [number, number, number] {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v);
  if (!m) throw new Error(`Version must be major.minor.patch, such as 1.2.0 (got "${v}")`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a),
    y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** Lists every place whose version or build differs from `release`, or is missing. */
export function drift(found: Map<string, Found>, release: Release): string[] {
  const out: string[] = [];
  for (const [file, f] of found) {
    if (!f.version.length) out.push(`${file}: no version found`);
    for (const v of new Set(f.version))
      if (v !== release.version) out.push(`${file}: version ${v}, expected ${release.version}`);
    if (file !== 'package-lock.json' && !f.build.length) out.push(`${file}: no build number found`);
    for (const b of new Set(f.build))
      if (b !== String(release.build)) out.push(`${file}: build ${b}, expected ${release.build}`);
  }
  return out;
}

/** The highest build number in any file, so a raise never reuses one. */
export function highestBuild(found: Map<string, Found>): number {
  let max = 0;
  for (const f of found.values())
    for (const b of f.build) if (/^\d+$/.test(b)) max = Math.max(max, Number(b));
  return max;
}

/** Works out the release a command asks for. `args` are the command-line arguments. */
export function plan(args: string[], found: Map<string, Found>): Release | null {
  const pkg = found.get('package.json')!;
  const current = pkg.version[0];
  const build = pkg.build.length ? Number(pkg.build[0]) : highestBuild(found);
  const [arg, ...rest] = args;
  if (rest.length) throw new Error('Give one version or one option.');
  if (arg === undefined || arg === '--check') return null;
  if (arg === '--sync') return { version: current, build };
  const next = highestBuild(found) + 1;
  if (next > MAX_BUILD) throw new Error(`Build ${next} is past Android's limit of ${MAX_BUILD}.`);
  if (arg === '--build') return { version: current, build: next };
  if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
  if (compareVersions(arg, current) < 0)
    throw new Error(`${arg} is lower than the current ${current}. Stores refuse lower versions.`);
  return { version: arg, build: next };
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const texts = new Map(targets.map((t) => [t.file, readFileSync(join(root, t.file), 'utf8')]));
  const found = new Map(targets.map((t) => [t.file, t.read(texts.get(t.file)!)]));
  const pkg = found.get('package.json')!;
  let release: Release | null;
  try {
    release = plan(process.argv.slice(2), found);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  if (!release) {
    const expected = {
      version: pkg.version[0],
      build: pkg.build.length ? Number(pkg.build[0]) : NaN,
    };
    const problems = drift(found, expected);
    if (problems.length) {
      console.error('Client versions differ from package.json:\n  ' + problems.join('\n  '));
      console.error('Run `npm run release:version -- --sync` to copy package.json everywhere.');
      process.exit(1);
    }
    console.log(`Every client is at ${expected.version} (build ${expected.build}).`);
    return;
  }
  for (const t of targets) {
    const before = texts.get(t.file)!;
    const after = t.write(before, release);
    if (after !== before) writeFileSync(join(root, t.file), after);
  }
  console.log(`Set every client to ${release.version} (build ${release.build}).`);
}

// Run only as a command, not when a test imports it. Real paths, since /tmp and /var are links on macOS.
const self = realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && realpathSync(process.argv[1]) === self) main();
