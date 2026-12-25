#!/usr/bin/env node
/*
 * JALSA — obfuscate.js
 * Runs inside GitHub Actions on the PUBLIC repo, against a copy of the game
 * fetched from the PRIVATE source repo. Produces an obfuscated HTML file
 * safe to publish (GitHub Pages) and to bundle inside the APK.
 *
 * SAFETY DESIGN (read before changing the options below):
 *  - Each inline <script> block in the game is obfuscated INDEPENDENTLY, in
 *    place, at its exact original position. Tag count/order never changes,
 *    so execution order relative to the three.min.js / peerjs.min.js loader
 *    tags (and the small typeof-THREE/typeof-Peer fallback snippets right
 *    after them) is preserved exactly.
 *  - renameGlobals is OFF on purpose. Jalsa builds its UI with HTML strings
 *    like `onclick="stMicTog()"` and exposes helpers as `window.X`. Those
 *    names are plain text to the obfuscator, not a real reference to the
 *    declaration, so renaming a top-level/global name would silently break
 *    every button or cross-script call that refers to it by that literal
 *    name. Keeping renameGlobals off means only the LOCAL variables inside
 *    each function are mangled — safe, and still the bulk of what makes the
 *    logic readable.
 *  - stringArray IS on. It only changes how literal string VALUES are
 *    stored at rest (base64 + rotation, decoded at runtime to the exact
 *    same value), so it can't break an onclick string or a window.* call by
 *    name, and each chunk gets its own self-contained decoder (no shared
 *    state between script tags).
 *  - controlFlowFlattening / deadCodeInjection / selfDefending are OFF:
 *    this is a real-time canvas/THREE.js/WebRTC game; those transforms cost
 *    real performance and/or can misbehave in Android WebView, for a
 *    secrecy gain that isn't worth the risk here.
 *
 * This is deterrence, not a vault: any obfuscated JS still has to run in a
 * real browser, so someone sufficiently patient (human or AI, given enough
 * tool calls) can still work through it. What this buys you is that a
 * casual look — or a quick paste into an AI — gives mangled local names,
 * hidden strings, and a comment-free single-line wall of code instead of
 * the readable source.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) {
  console.error('usage: node obfuscate.js <input.html> <output.html>');
  process.exit(1);
}

let html = fs.readFileSync(inPath, 'utf8');
const originalLen = html.length;

// 1) Strip the internal "VERSION PROTOCOL" banner comment from the shipped
//    copy only (it documents private dev conventions; no reason to publish it).
html = html.replace(/<!--\s*\n\s*╔[\s\S]*?VERSION PROTOCOL[\s\S]*?╚[\s\S]*?-->\s*\n?/,
  m => (m.includes('JALSA_VERSION') ? '' : m));

// 2) Find every inline <script> (no src=) with its exact offsets.
const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
const matches = [];
let m;
let skipped = 0;
while ((m = scriptRe.exec(html))) {
  // Data blocks (e.g. type="text/plain" holding JSON) are not JavaScript:
  // leave them byte-for-byte untouched, the game reads them as text.
  const openTag = m[0].slice(0, m[0].indexOf('>') + 1);
  const t = openTag.match(/\stype\s*=\s*["']?([^"'\s>]+)/i);
  if (t && !/^(text\/javascript|application\/javascript|module)$/i.test(t[1])) { skipped++; continue; }
  matches.push({ bodyStart: m.index + m[0].indexOf('>', 0) + 1, bodyEnd: m.index + m[0].length - '</script>'.length, body: m[1] });
}
if (matches.length === 0) {
  console.error('No inline <script> blocks found — refusing to produce an empty build.');
  process.exit(1);
}
console.log(`Found ${matches.length} inline JS blocks (skipped ${skipped} data blocks).`);

const OPTS = {
  compact: true,
  simplify: true,
  renameGlobals: false,
  identifierNamesGenerator: 'hexadecimal',
  numbersToExpressions: true,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.8,
  rotateStringArray: true,
  shuffleStringArray: true,
  splitStrings: false,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  selfDefending: false,
  disableConsoleOutput: true,
  target: 'browser',
};

const tmpDir = fs.mkdtempSync('/tmp/jalsa-ob-');
const obfuscated = matches.map((entry, i) => {
  let code;
  try {
    code = JavaScriptObfuscator.obfuscate(entry.body, OPTS).getObfuscatedCode();
  } catch (e) {
    console.error(`Chunk ${i} (chars ${entry.bodyStart}-${entry.bodyEnd}) failed to obfuscate:`, e.message);
    process.exit(1);
  }
  // The obfuscator may print a literal "</script>" or "<!--" from a string,
  // which would cut the tag short in HTML. Escape both (same value in JS).
  code = code.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\x21--');
  // Syntax-only sanity check (doesn't execute, doesn't need other chunks' globals).
  const f = path.join(tmpDir, `chunk${i}.js`);
  fs.writeFileSync(f, code);
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  } catch (e) {
    console.error(`Chunk ${i} failed node --check after obfuscation:`);
    console.error(e.stderr ? e.stderr.toString() : e.message);
    process.exit(1);
  }
  return code;
});

// 3) Splice the obfuscated bodies back in, in reverse order so earlier
//    offsets stay valid, touching nothing outside the script tags.
let out = html;
for (let i = matches.length - 1; i >= 0; i--) {
  out = out.slice(0, matches[i].bodyStart) + obfuscated[i] + out.slice(matches[i].bodyEnd);
}

// 4) Structural sanity: the REAL script tags must be identical before/after.
//    Plain text "<script" inside a JS string (document.write) is not a tag and
//    legitimately disappears once strings are encoded, so don't count raw text.
const realTags = src => {
  const re = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  const tags = [];
  let t;
  while ((t = re.exec(src))) {
    if (t[1] && t[1].toLowerCase() === 'script') tags.push(t[0].slice(0, t[0].indexOf('>') + 1));
  }
  return tags;
};
const tagsBefore = realTags(html);
const tagsAfter = realTags(out);
if (JSON.stringify(tagsBefore) !== JSON.stringify(tagsAfter)) {
  console.error(`Script tags changed (${tagsBefore.length} -> ${tagsAfter.length}) — refusing to write output.`);
  process.exit(1);
}
console.log(`Script tags unchanged: ${tagsAfter.length}.`);
if (out.length < originalLen * 0.5) {
  console.error('Output suspiciously small compared to input — refusing to write output.');
  process.exit(1);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, out, 'utf8');
console.log(`OK: wrote ${outPath} (${out.length} bytes, was ${originalLen}).`);
