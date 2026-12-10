#!/usr/bin/env node
// integrations/course-slides/cli.mjs
//
// Convert a Vriddhi Studio deck into a Vriddhi Engineering artefact.
//
//   node integrations/course-slides/cli.mjs slides deck.json --topic m1-t1 [--module m1]
//   node integrations/course-slides/cli.mjs prep   deck.json --topic m1-t1 [--subject "Microeconomics"]
//   node integrations/course-slides/cli.mjs key    deck.json
//
// Reads a deck from a file (or stdin with `-`), writes JSON to stdout.
// Exit code 2 when the deck produced warnings, so a CI step can fail loudly.

import { readFile } from 'node:fs/promises';

import { deckToCourseSlides, deckToPrepTopic, explainerCacheKey } from './adapter.mjs';

const USAGE = `Usage:
  cli.mjs slides <deck.json|-> --topic <topicId> [--module <moduleId>]
  cli.mjs prep   <deck.json|-> --topic <topicId> [--subject <name>] [--module <name>]
  cli.mjs key    <deck.json>`;

function parseArgs(argv) {
  const [command, file, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const name = token.slice(2);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      options[name] = true;
    } else {
      options[name] = value;
      i += 1;
    }
  }
  return { command, file, options };
}

async function readDeck(file) {
  const raw = file === '-' ? await readStdin() : await readFile(file, 'utf8');
  const parsed = JSON.parse(raw);
  // Accept either a bare deck, a Studio lesson record, or a saved slides array.
  if (Array.isArray(parsed)) return { scenes: parsed };
  if (Array.isArray(parsed.scenes)) return parsed;
  if (Array.isArray(parsed.slides)) return { scenes: parsed.slides };
  throw new Error('Input must be a scenes array, or an object with a scenes/slides array.');
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function main() {
  const { command, file, options } = parseArgs(process.argv.slice(2));
  if (!command || !file) {
    console.error(USAGE);
    process.exit(1);
  }

  const deck = await readDeck(file);

  if (command === 'slides') {
    const { slides, warnings } = deckToCourseSlides(deck, {
      topicId: options.topic,
      moduleId: options.module || 'm1',
      courseLine: options.course || '',
    });
    process.stdout.write(`${JSON.stringify({ slides, warnings }, null, 2)}\n`);
    if (warnings.length) process.exitCode = 2;
    return;
  }

  if (command === 'prep') {
    const { patch, warnings } = deckToPrepTopic(deck, {
      topicId: options.topic,
      subjectName: options.subject || '',
      moduleName: options.module || '',
    });
    process.stdout.write(`${JSON.stringify({ patch, warnings }, null, 2)}\n`);
    if (warnings.length) process.exitCode = 2;
    return;
  }

  if (command === 'key') {
    const meta = deck.meta || {};
    const key = explainerCacheKey({
      program: meta.program,
      subject: meta.subject,
      module: meta.module,
      topic: meta.topic || deck.title,
      source: JSON.stringify(deck.scenes),
      model: meta.model || '',
      promptVersion: meta.promptVersion || 'explainer-v1',
    });
    process.stdout.write(`${JSON.stringify(key, null, 2)}\n`);
    return;
  }

  console.error(`Unknown command "${command}".\n\n${USAGE}`);
  process.exit(1);
}

main().catch((error) => {
  console.error(`error: ${error.message}`);
  process.exit(1);
});
