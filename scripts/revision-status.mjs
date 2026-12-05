#!/usr/bin/env node
/**
 * Revision coverage report.
 *
 * Usage:
 *   node scripts/revision-status.mjs
 *   node scripts/revision-status.mjs --missing
 *   node scripts/revision-status.mjs --json
 */

import fs from 'node:fs';
import path from 'node:path';

const NOTES_DIR = path.join(process.cwd(), 'src/content/notes');
const args = new Set(process.argv.slice(2));
const showMissing = args.has('--missing');
const asJson = args.has('--json');

function wordCount(value) {
  return String(value || '').split(/\s+/).filter(Boolean).length;
}

function sheetStats(sheet) {
  if (!sheet || !Array.isArray(sheet.items)) return null;
  let words = wordCount((sheet.tldr || []).join(' '));
  for (const item of sheet.items) {
    words += wordCount(item.topic);
    words += wordCount((item.facts || []).join(' '));
    words += wordCount(item.pitfall);
    words += wordCount(item.trigger);
    if (item.check) words += wordCount(item.check.q) + wordCount(item.check.a);
    for (const row of item.table?.rows || []) words += wordCount(row.join(' '));
  }
  return {
    items: sheet.items.length,
    words,
    minutes: sheet.timeMinutes || Math.max(2, Math.round(words / 120)),
  };
}

const subjects = [];
for (const subjectName of fs.readdirSync(NOTES_DIR)) {
  const subjectPath = path.join(NOTES_DIR, subjectName);
  if (!fs.statSync(subjectPath).isDirectory() || subjectName.startsWith('_') || subjectName.startsWith('.')) {
    continue;
  }

  const lectures = [];
  for (const folderName of fs.readdirSync(subjectPath)) {
    const lecturePath = path.join(subjectPath, folderName);
    if (!fs.statSync(lecturePath).isDirectory()) continue;

    const files = fs.readdirSync(lecturePath);
    const htmlFile = files.find((file) => file.endsWith('.html'));
    if (!htmlFile) continue;

    const revisionFile = files.find((file) => file.endsWith('_revision.json'));
    let stats = null;
    let issue = '';
    if (revisionFile) {
      try {
        stats = sheetStats(JSON.parse(fs.readFileSync(path.join(lecturePath, revisionFile), 'utf8')));
        if (!stats) issue = 'no items';
        else if (stats.items < 4 || stats.items > 12) issue = `${stats.items} items`;
        else if (stats.words < 180 || stats.words > 500) issue = `${stats.words} words`;
      } catch (error) {
        issue = `invalid JSON: ${error.message}`;
      }
    }

    lectures.push({
      folderName,
      hasRevision: Boolean(stats),
      revisionFile: revisionFile || null,
      stats,
      issue,
    });
  }

  subjects.push({
    subject: subjectName,
    total: lectures.length,
    covered: lectures.filter((lecture) => lecture.hasRevision).length,
    lectures,
  });
}

const totalLectures = subjects.reduce((sum, subject) => sum + subject.total, 0);
const covered = subjects.reduce((sum, subject) => sum + subject.covered, 0);
const missing = subjects.flatMap((subject) =>
  subject.lectures
    .filter((lecture) => !lecture.hasRevision)
    .map((lecture) => ({
      subject: subject.subject,
      folderName: lecture.folderName,
    }))
);

if (asJson) {
  console.log(JSON.stringify({ totalLectures, covered, missing: missing.length, subjects }, null, 2));
  process.exit(0);
}

console.log(`Revision coverage: ${covered}/${totalLectures} lectures\n`);

for (const subject of subjects) {
  const flag = subject.covered === subject.total ? 'OK ' : subject.covered === 0 ? '-- ' : '.. ';
  console.log(`${flag}${subject.subject}: ${subject.covered}/${subject.total}`);
  const problems = subject.lectures.filter((lecture) => lecture.issue);
  for (const lecture of problems) {
    console.log(`     ! ${lecture.folderName}: ${lecture.issue}`);
  }
}

if (showMissing) {
  console.log('\nMissing revision sheets:');
  for (const entry of missing) {
    console.log(`  ${entry.subject}/${entry.folderName}`);
  }
} else if (missing.length) {
  console.log(`\n${missing.length} lecture(s) still need a revision sheet. Run with --missing to list them.`);
}
