// scripts/version.ts: one version and build number across package.json, the
// Mac Info.plist, the Android Gradle file and the iPhone Xcode project. Reads
// the real files; every write happens in memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  compareVersions,
  drift,
  highestBuild,
  parseVersion,
  plan,
  targets,
  type Found,
} from '../scripts/version';

const text = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const foundNow = () => new Map(targets.map((t) => [t.file, t.read(text(t.file))]));

test('every client has the version and build in package.json', () => {
  const found = foundNow();
  const pkg = found.get('package.json')!;
  assert.equal(pkg.build.length, 1, 'package.json has a buildNumber');
  const problems = drift(found, { version: pkg.version[0], build: Number(pkg.build[0]) });
  assert.deepEqual(problems, [], 'run `npm run release:version -- --sync`');
});

test('writing a release changes only the version and build lines in each file', () => {
  const release = { version: '9.8.7', build: 4242 };
  for (const t of targets) {
    const before = text(t.file);
    const after = t.write(before, release);
    const found = t.read(after);
    assert.ok(found.version.length, t.file);
    assert.ok(
      found.version.every((v) => v === '9.8.7'),
      t.file,
    );
    assert.ok(
      found.build.every((b) => b === '4242'),
      t.file,
    );
    const a = before.split('\n'),
      b = after.split('\n');
    if (t.file === 'package.json') {
      // buildNumber may be a new line; nothing else moves.
      assert.ok(b.length - a.length <= 1, t.file);
      continue;
    }
    assert.equal(b.length, a.length, t.file);
    const changed = a.filter((line, i) => line !== b[i]);
    assert.ok(changed.length > 0, t.file);
    for (const line of changed) assert.match(line, /version/i, `${t.file} changed: ${line}`);
    // Writing the same release again changes nothing.
    assert.equal(t.write(after, release), after, t.file);
  }
});

const sample = (): Map<string, Found> =>
  new Map([
    ['package.json', { version: ['1.2.0'], build: ['7'] }],
    ['package-lock.json', { version: ['1.2.0', '1.2.0'], build: [] }],
    ['clients/macos/Info.plist', { version: ['1.2.0'], build: ['9'] }],
    ['clients/mobile/android/app/build.gradle', { version: ['1.1.0'], build: ['7'] }],
  ]);

test('a new version or build takes the highest build anywhere plus one', () => {
  const found = sample();
  assert.equal(highestBuild(found), 9);
  assert.deepEqual(plan(['1.3.0'], found), { version: '1.3.0', build: 10 });
  assert.deepEqual(plan(['--build'], found), { version: '1.2.0', build: 10 });
  assert.deepEqual(plan(['--sync'], found), { version: '1.2.0', build: 7 });
  assert.equal(plan([], found), null);
  assert.equal(plan(['--check'], found), null);
});

test('versions are major.minor.patch and never go down', () => {
  assert.deepEqual(parseVersion('10.0.3'), [10, 0, 3]);
  for (const bad of ['1.0', '1.0.0-beta', 'v1.0.0', '01.0.0', '1.0.0.0'])
    assert.throws(() => parseVersion(bad), /major\.minor\.patch/, bad);
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.throws(() => plan(['1.1.9'], sample()), /lower than the current 1\.2\.0/);
  assert.throws(() => plan(['--bump'], sample()), /Unknown option/);
  assert.throws(() => plan(['1.3.0', '--build'], sample()), /one version or one option/);
});

test('drift names each file and value that differs', () => {
  assert.deepEqual(drift(sample(), { version: '1.2.0', build: 7 }), [
    'clients/macos/Info.plist: build 9, expected 7',
    'clients/mobile/android/app/build.gradle: version 1.1.0, expected 1.2.0',
  ]);
});
