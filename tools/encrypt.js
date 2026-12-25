#!/usr/bin/env node
/*
 * JALSA — encrypt.js
 * Encrypts the obfuscated HTML with AES-256-GCM before it is published to
 * the PUBLIC GitHub Pages URL. Without this, the GitHub Pages URL serves
 * the obfuscated HTML in plain text — anyone (human or AI) who opens that
 * URL in a browser and views source gets the exact same code as the APK,
 * with zero need to touch the APK at all. This step closes that leak: the
 * published file becomes opaque binary, useless without the key, and the
 * key never leaves the compiled native (Java) layer of the APK.
 *
 * Output format (binary): [12-byte IV][ciphertext][16-byte GCM auth tag]
 */
'use strict';
const fs = require('fs');
const crypto = require('crypto');

const [, , inPath, outPath, keyHex] = process.argv;
if (!inPath || !outPath || !keyHex) {
  console.error('usage: node encrypt.js <input.html> <output.bin> <key_hex_64chars>');
  process.exit(1);
}
if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
  console.error('key must be exactly 64 hex characters (32 bytes / AES-256). Generate one with: openssl rand -hex 32');
  process.exit(1);
}

const key = Buffer.from(keyHex, 'hex');
const iv = crypto.randomBytes(12);
const plaintext = fs.readFileSync(inPath, 'utf8');

const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
const authTag = cipher.getAuthTag();

const out = Buffer.concat([iv, ciphertext, authTag]);
fs.writeFileSync(outPath, out);
console.log(`OK: wrote ${outPath} (${out.length} bytes, plaintext was ${plaintext.length} chars).`);
