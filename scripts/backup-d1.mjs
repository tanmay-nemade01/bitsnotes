#!/usr/bin/env node
/**
 * backup-d1.mjs
 *
 * Exports the remote Cloudflare D1 database (`bitsnotes_auth`), compresses it
 * with gzip, and uploads it to the R2 bucket (`bitsnotes`) under
 * `backups/d1/bitsnotes_auth-YYYY-MM-DD.sql.gz`.
 *
 * Usage:
 *   node scripts/backup-d1.mjs            # export + gzip + upload to R2
 *   node scripts/backup-d1.mjs --dry-run  # print planned steps without calling wrangler
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dryRun = process.argv.includes('--dry-run');
const dateStamp = new Date().toISOString().slice(0, 10);
const dbName = 'bitsnotes_auth';
const r2Bucket = 'bitsnotes';
const r2Key = `backups/d1/${dbName}-${dateStamp}.sql.gz`;

const workDir = join(tmpdir(), 'bitsnotes-backups');
const sqlPath = join(workDir, `${dbName}-${dateStamp}.sql`);
const gzPath = `${sqlPath}.gz`;

function runWrangler(args) {
  const bin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(bin, ['wrangler', ...args], { stdio: 'inherit' });
}

function main() {
  if (dryRun) {
    console.log(`[dry-run] Would export D1 "${dbName}" -> ${sqlPath}`);
    console.log(`[dry-run] Would gzip -> ${gzPath}`);
    console.log(`[dry-run] Would upload to R2 "${r2Bucket}/${r2Key}"`);
    return;
  }

  mkdirSync(workDir, { recursive: true });
  try {
    console.log(`Exporting remote D1 database "${dbName}"...`);
    runWrangler(['d1', 'export', dbName, '--remote', '--output', sqlPath]);

    const sqlBytes = readFileSync(sqlPath);
    const gzBytes = gzipSync(sqlBytes, { level: 9 });
    writeFileSync(gzPath, gzBytes);
    console.log(`Compressed ${sqlBytes.length} bytes -> ${gzBytes.length} bytes`);

    console.log(`Uploading to R2: ${r2Bucket}/${r2Key}...`);
    runWrangler(['r2', 'object', 'put', `${r2Bucket}/${r2Key}`, '--file', gzPath, '--content-type', 'application/gzip', '--remote']);
    console.log('D1 backup uploaded successfully.');
  } finally {
    try { unlinkSync(sqlPath); } catch {}
    try { unlinkSync(gzPath); } catch {}
  }
}

main();
