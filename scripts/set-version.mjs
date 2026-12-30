// Sets the version everywhere it is stored: node scripts/set-version.mjs <X.Y.Z | patch | minor | major>
// Prints the resulting version.
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const places = [
  ['packages/vs-extension/source.extension.vsixmanifest', /(<Identity [^>]*Version=")([^"]+)/],
  ['packages/extension/package.json', /("version": ")([^"]+)/],
  ['packages/extension/src/harnessSession.ts', /(__VEXIL_VERSION__ : ')([^']+)/],
  ['packages/installer/Vexil.Installer.csproj', /(<PayloadVersion [^>]*>)([^<]+)/],
  ['packages/vs-extension/Vexil.VisualStudio.csproj', /(<Version>)([^<]+)/],
  ['packages/vs-extension/Vexil.VisualStudio.csproj', /(<AssemblyVersion>)([^<]+)/, '.0'],
  ['packages/vs-extension/Vexil.VisualStudio.csproj', /(<FileVersion>)([^<]+)/, '.0'],
];

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const current = places[0][1].exec(read(places[0][0]))?.[2];
const [major, minor, patch] = (current ?? '').split('.').map(Number);
const wanted = process.argv[2] ?? '';
const version = {
  major: `${major + 1}.0.0`,
  minor: `${major}.${minor + 1}.0`,
  patch: `${major}.${minor}.${patch + 1}`,
}[wanted] ?? wanted.replace(/^v/, '');
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`Expected a version such as 1.2.3, or patch, minor or major. Got: ${wanted}`);
  process.exit(1);
}

for (const [file, pattern, suffix = ''] of places) {
  const text = read(file);
  if (!pattern.test(text)) throw new Error(`No version found in ${file}`);
  const next = text.replace(pattern, (_, before) => before + version + suffix);
  if (next !== text) fs.writeFileSync(path.join(root, file), next);
}
console.log(version);
