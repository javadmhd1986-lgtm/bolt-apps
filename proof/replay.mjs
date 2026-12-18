// Independent replay of the two transforms, using the toolkit's signed pack reader
// and YAML parser. It does not start the desktop launcher or call a service.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readPack } from '../toolkit/lib/pack.mjs';
import { parseYaml } from '../toolkit/lib/yamlsubset.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const app = 'apps/handover-dates';
const pack = 'proof/handover-dates.boltpack';
const bytes = name => fs.readFileSync(new URL('../' + name, import.meta.url));
const digest = createHash('sha256').update(bytes(pack)).digest('hex');
assert.equal(digest, '66c3ec848542b711f068ac85ca7d922b679c31217d516a0e3575431619781a44');
const cli = (...args) => execFileSync(process.execPath, ['toolkit/bin/bolt-apps.mjs', ...args],
  { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 15000 });
const lint = JSON.parse(cli('lint', app, '--json'));
assert(lint.ok && lint.reports.length === 1 && !lint.reports[0].findings.length);
cli('verify', app);
cli('verify', pack);
const bundle = readPack(new URL('handover-dates.boltpack', import.meta.url));
assert(bundle.ok, bundle.reason);
assert.equal(bundle.meta.pack.pack_id, 'handover-dates');
assert.equal(bundle.files.size, 2);
const listing = JSON.parse(bytes(app + '/bolt-app.json'));
assert.deepEqual(bundle.meta.listing, listing);
console.log('Toolkit lint and verify passed. Self-signed archive SHA-256', digest);

function decode(node) {
  if (node.t === 's') return node.v;
  if (node.t === 'l') return node.items.map(decode);
  if (node.t === 'm') return Object.fromEntries(node.entries.map(e => [e.key, decode(e.value)]));
  throw Error('Unsupported YAML node');
}

const pipes = {};
for (const [path, data] of bundle.files) {
  assert(data.equals(bytes(app + '/' + path)), 'Pack differs from ' + path);
  const spec = decode(parseYaml(data.toString('utf8')));
  assert.equal(spec.runtime, 'transform');
  assert.equal(spec.id, spec.chip);
  assert.equal(path, 'utilities/' + spec.id + '.yaml');
  pipes[spec.id] = spec.transform.pipe;
}
console.log('Both YAML files and the manifest match the submitted source.');

// This is deliberately limited to the operations declared by Handover dates.
function run(pipe, input) {
  let result = input;
  for (const step of pipe) {
    if (step === 'lines') result = result.split(/\r?\n/);
    else if (step === 'dedupe') result = Array.from(new Set(result));
    else if (step === 'trim') result = result.trim();
    else if (typeof step === 'object' && step.replace) {
      const { from, to, flags } = step.replace;
      result = result.replace(new RegExp(from, flags), to);
    } else if (step.filter?.matches) {
      const re = new RegExp(step.filter.matches);
      result = result.filter(line => re.test(line));
    } else if (step.template) {
      result = step.template.replaceAll('{value}', () => result);
    } else throw Error('Unsupported transform');
  }
  return Array.isArray(result) ? result.join('\n') : result;
}

const { tests } = listing;
for (const test of tests) assert.equal(run(pipes[test.target], test.input), test.expect, test.name);
let mutations = 0;
for (const [id, pipe] of Object.entries(pipes)) {
  const relevant = tests.filter(test => test.target === id);
  if (id === 'dates') {
    relevant.push({ input: '٠١/٠٢/٣٤٥٦\n٠٧/٠٨/١٩٣٤', expect: '07/08/1934' });
    assert.equal(run(pipe, relevant.at(-1).input), relevant.at(-1).expect);
  }
  for (let i = 0; i < pipe.length; i++) {
    const changed = pipe.filter((_, j) => i !== j);
    const caught = relevant.some(test => {
      try { return run(changed, test.input) !== test.expect; }
      catch { return true; }
    });
    assert(caught, 'No test caught the removal of ' + id + ' step ' + i);
    mutations++;
  }
}
console.log(tests.length, 'examples passed.', mutations, 'single-step omissions detected.');

const pad = n => String(n).padStart(2, '0');
const arabic = s => s.replace(/[0-9]/g, d => '٠١٢٣٤٥٦٧٨٩'[d]);
let total = 0, kept = 0;
for (let a = 0; a < 100; a++) for (let b = 0; b < 100; b++) {
  const date = pad(a) + '/' + pad(b) + '/2027';
  const ambiguous = a >= 1 && a <= 12 && b >= 1 && b <= 12 && a !== b;
  for (const raw of [date, arabic(date)]) {
    assert.equal(run(pipes.dates, raw), ambiguous ? date : '', raw);
    total++;
    if (ambiguous) kept++;
  }
}
console.log(total, 'date checks passed.', kept, 'ambiguous.', total - kept, 'excluded.');
console.log('\n=dates\n' + tests[0].input + '\n\nResult\n' + run(pipes.dates, tests[0].input));
console.log('\n=dateask ACME-123\n' + run(pipes.dateask, 'ACME-123'));

if (process.argv.includes('--preview')) {
  const template = bytes('proof/preview.html').toString('utf8');
  const scope = { pipes, digest, total, kept, mutations, examples: tests.length };
  const html = template.replace('/* REPLAY */', () =>
    'const run = ' + run.toString() + ';\nconst info = ' + JSON.stringify(scope).replaceAll('<', '\\u003c') + ';');
  const out = new URL('local-preview.html', import.meta.url);
  fs.writeFileSync(out, html);
  console.log('\nOpen proof/local-preview.html to try the checked transforms locally.');
}
